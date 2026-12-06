import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {test} from 'node:test';
import {createCapacityHarness} from './gateway-capacity-harness.js';
import {developmentFixtureFlags,issueSyntheticToken,syntheticMcp,upgradeSyntheticDevelopment} from '../fixtures/optimization-client.js';
import {canonicalOperationJson} from '../../packages/contracts/src/canonical-operation.js';
import {developmentToolNames,type BrowserToolV2} from '../../packages/contracts/src/development-v2.js';
import {segmentKindSchema,type SegmentRequest} from '../../packages/contracts/src/operations-v2.js';
import {v2Permissions} from '../../packages/contracts/src/target.js';

test('REM-R11 adjudicates definite rejections and lost admissions without confusing execution with result delivery',async()=>{
  const h=await createCapacityHarness(1,developmentFixtureFlags,{entryPoint:'tests/fixtures/admission-delivery-runtime.ts'});
  try {
    const f=h.fixtures[0]!,target=await upgradeSyntheticDevelopment(h,f),token=await issueSyntheticToken(h,f);
    const newKey=()=> 'k2.'+Date.now()+'.'+crypto.randomUUID();
    const request=async(tool:string,args:unknown)=>{
      const response=await h.mf.dispatchFetch('https://capacity.test/mcp/'+f.agentId,{
        method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json',
          Accept:'application/json, text/event-stream','MCP-Protocol-Version':'2025-11-25'},
        body:JSON.stringify({jsonrpc:'2.0',id:crypto.randomUUID(),method:'tools/call',params:{name:tool,arguments:args}}),
      });
      assert.equal(response.status,200);
      return (await response.json() as {result:{isError:boolean;structuredContent:Record<string,unknown>}}).result;
    };
    const args=()=>({target,operationKey:newKey(),waitMs:0,files:[{path:'main.pjs'}]});
    const denied=await request('read',{...args(),files:[]});
    assert.equal(denied.isError,true);
    assert.equal(denied.structuredContent.admissionOutcome,'REJECTED');
    assert.equal(denied.structuredContent.operationId,null);
    assert.equal(denied.structuredContent.effectState,'NONE');
    const missing=await request('operation_status',{target,operationId:crypto.randomUUID(),waitMs:0});
    assert.equal(missing.isError,true);
    assert.equal(missing.structuredContent.phase,'REJECTED');
    assert.equal(missing.structuredContent.effectState,'NONE');
    assert.equal(missing.structuredContent.admissionOutcome,undefined);
    const invalidLookup=await request('operation_status',{target,operationId:'invalid',waitMs:0});
    assert.equal(invalidLookup.isError,true);
    assert.equal(invalidLookup.structuredContent.phase,'REJECTED');
    assert.equal(invalidLookup.structuredContent.admissionOutcome,undefined);

    const replayArgs=args(),stub=h.wns.get(h.wns.idFromName(f.workspaceId));
    await h.internal(stub,'/__fixture_lose_admission',{});
    const lost=await request('read',replayArgs);
    assert.equal(lost.isError,true);
    assert.equal(lost.structuredContent.admissionOutcome,'UNKNOWN');
    assert.equal(lost.structuredContent.operationKey,replayArgs.operationKey);
    const recovered=await request('operation_status',{target,operationKey:replayArgs.operationKey,waitMs:0});
    const operationId=recovered.structuredContent.operationId;
    assert.equal(recovered.structuredContent.phase,'ADMITTED');
    assert.equal(typeof operationId,'string');
    const conflict=await request('read',{...replayArgs,files:[{path:'index.html'}]});
    assert.equal(conflict.structuredContent.admissionOutcome,'REJECTED');
    assert.equal(conflict.structuredContent.operationId,null);
    assert.equal(conflict.structuredContent.effectState,'NONE');

    await h.browser(f,'poll',{waitMs:0});
    await h.browser(f,'reply',{operationId,phase:'RUNNING'});
    await h.browser(f,'reply',{operationId,phase:'SUCCEEDED',result:{operationId,status:'SUCCEEDED',
      effectState:'NONE',data:{resultAvailability:'TOO_LARGE'}}});
    const result=await request('operation_status',{target,operationKey:replayArgs.operationKey,waitMs:0});
    assert.equal(result.structuredContent.phase,'SUCCEEDED');
    assert.equal(result.structuredContent.effectState,'NONE');
    assert.equal(result.structuredContent.resultAvailability,'TOO_LARGE');
    assert.equal(result.structuredContent.resultUnavailableReason,'ADAPTER_LIMIT');
    assert.equal(result.isError,true);
    await h.internal(stub,'/__fixture_age_result',{operationId});
    const older=await request('operation_status',{target,operationId,waitMs:0});
    assert.equal(older.structuredContent.phase,'SUCCEEDED');
    assert.equal(older.structuredContent.resultAvailability,'TOO_LARGE');
    assert.equal((older.structuredContent.error as {code:string}).code,'RESULT_TOO_LARGE');
  } finally {await h.close();}
});

test('REM-R11 a retired summary preserves its exact phase without inferring one for a legacy key',async t=>{
  for(const mode of ['legacy','native'] as const)await t.test(mode,async()=>{
    const h=await createCapacityHarness(1,{...developmentFixtureFlags,CANONICAL_STORAGE_MODE:mode},
      {entryPoint:'tests/fixtures/admission-delivery-runtime.ts'});
    try{
      const f=h.fixtures[0]!,target=await upgradeSyntheticDevelopment(h,f),token=await issueSyntheticToken(h,f);
      const stub=h.wns.get(h.wns.idFromName(f.workspaceId));
      for(const oldWriter of [false,true]){
        const operationKey=`k2.${Date.now()}.${crypto.randomUUID()}`;
        const args={target,operationKey,files:[{path:`scratch/fixture-${oldWriter}.txt`,content:'synthetic',encoding:'utf8',ifAbsent:true}]};
        const admitted=await syntheticMcp(h,f,token,'write',args);
        assert.equal(admitted.phase,'ADMITTED');
        const operationId=String(admitted.operationId);
        const poll=await h.browser(f,'poll',{waitMs:0});
        assert.equal((poll.operations as Array<{operationId:string}>)[0]?.operationId,operationId);
        await h.browser(f,'reply',{operationId,phase:'RUNNING'});
        await h.browser(f,'reply',{operationId,phase:'SUCCEEDED',result:{operationId,status:'SUCCEEDED',effectState:'VERIFIED'}});
        const status=await syntheticMcp(h,f,token,'operation_status',{target,operationId});
        assert.equal(status.phase,'SUCCEEDED');
        assert.equal(status.effectState,'KNOWN');
        await h.internal(stub,'/__fixture_retained_key_history',{operationId,oldWriter});
        if(!oldWriter){
          const aged=await syntheticMcp(h,f,token,'operation_status',{target,operationId},true);
          assert.equal((aged.error as {code:string}).code,'NOT_FOUND');
        }
        const replay=await syntheticMcp(h,f,token,'write',args,true);
        assert.equal(replay.admissionOutcome,'ADMITTED');
        assert.equal(replay.operationId,operationId);
        assert.equal(replay.operationKey,operationKey);
        assert.equal(replay.phase,oldWriter?undefined:'SUCCEEDED');
        assert.equal(replay.effectState,oldWriter?undefined:'KNOWN');
        assert.equal(replay.resultAvailability,'EXPIRED');
        assert.equal(replay.resultUnavailableReason,'SUMMARY_RETIRED');
        const conflict=await syntheticMcp(h,f,token,'write',{...args,files:[{...args.files[0],content:'other'}]},true);
        assert.equal((conflict.error as {code:string}).code,'IDEMPOTENCY_CONFLICT');
        assert.equal(conflict.operationId,null);
        assert.deepEqual((await h.browser(f,'poll',{waitMs:0})).operations,[]);
      }
    }finally{await h.close();}
  });
});

test('REM-R07 retains a versioned plan with durable admission and an exact delivery-control replay',async()=>{
  const h=await createCapacityHarness(1,developmentFixtureFlags,{entryPoint:'tests/fixtures/admission-delivery-runtime.ts'});
  try{
    const f=h.fixtures[0]!,target=await upgradeSyntheticDevelopment(h,f),token=await issueSyntheticToken(h,f);
    const operationKey='k2.'+Date.now()+'.'+crypto.randomUUID();
    const file={path:'scratch/planned.txt',ifAbsent:true,encoding:'utf8',content:'synthetic'};
    const args={target,operationKey,files:[file]};
    const admitted=await syntheticMcp(h,f,token,'write',args);
    assert.equal(admitted.phase,'ADMITTED');
    const operationId=String(admitted.operationId);
    const stub=h.wns.get(h.wns.idFromName(f.workspaceId));
    const stored=()=>h.internal(stub,'/__fixture_operation_plan',{operationId});
    const snapshot=await stored();
    const plan=snapshot.effectPlan as {version:number;target:string;epoch:number;actions:unknown[]};
    assert.equal(plan.version,2);
    assert.equal(plan.target,target);
    assert.equal(plan.epoch,admitted.epoch);
    const canonical='{"files":[{"content":"synthetic","encoding":"utf8","ifAbsent":true,"path":"scratch/planned.txt"}]}';
    assert.deepEqual(plan.actions,[{index:0,tool:'write',argsDigest:'v2:'+createHash('sha256').update(canonical).digest('hex'),
      permissions:['READ_SOURCE','WRITE_SOURCE'],segments:[{kind:'source-publication',invocations:1,paths:[file.path],
        fileChanges:[{path:file.path,digest:createHash('sha256').update(file.content).digest('hex'),basePresent:false}]}]}]);
    assert.match(String(snapshot.effectPlanDigest),/^v2:[a-f0-9]{64}$/);
    assert.equal(JSON.stringify(plan).includes('synthetic'),false);
    const retry=await syntheticMcp(h,f,token,'write',{...args,waitMs:2});
    assert.equal(retry.operationId,operationId);
    const polled=await h.browser(f,'poll',{waitMs:0});
    assert.equal((polled.operations as {operationId:string}[])[0]?.operationId,operationId);
    const dispatch=await h.internal(h.registry,'/__fixture_dispatch_input',{});
    const intent=dispatch.dispatchIntent as Record<string,unknown>;
    assert.equal(dispatch.operationId,operationId);
    assert.equal(intent.planDigest,snapshot.effectPlanDigest);
    assert.equal(intent.version,3);
    assert.equal(typeof intent.attemptId,'string');
    const exact=()=>h.internal(h.registry,'/internal/dispatch',dispatch);
    const firstIdentity=(await exact()).dispatchIdentity;
    assert.match(String(firstIdentity),/^v2:[a-f0-9]{64}$/);
    await assert.rejects(h.internal(h.registry,'/internal/dispatch',{...dispatch,
      dispatchIntent:{...intent,attemptId:crypto.randomUUID()}}),/CONFLICT/);
    assert.equal((await exact()).dispatchIdentity,firstIdentity);
    assert.deepEqual((await h.browser(f,'poll',{waitMs:0})).operations,[]);
    await h.browser(f,'reply',{operationId,phase:'RUNNING'});
    const segment={sequence:0,digest:'a'.repeat(64)};
    await assert.rejects(h.browser(f,'segment',{operationId,segment:{...segment,kind:'public-post'}}),/SCOPE_DENIED/);
    const permit=await h.browser(f,'segment',{operationId,segment:{...segment,kind:'source-publication'}});
    assert.equal(permit.sequence,0);
    await h.browser(f,'reply',{operationId,phase:'SUCCEEDED',result:{operationId,status:'SUCCEEDED',effectState:'VERIFIED'}});
    assert.deepEqual(await stored(),snapshot);

    const read=await syntheticMcp(h,f,token,'read',{target,operationKey:'k2.'+Date.now()+'.'+crypto.randomUUID(),files:[{path:file.path}]});
    assert.equal(read.phase,'ADMITTED');
    await h.browser(f,'poll',{waitMs:0});
    await h.browser(f,'reply',{operationId:read.operationId,phase:'RUNNING'});
    await assert.rejects(h.browser(f,'segment',{operationId:read.operationId,segment:{...segment,kind:'source-publication'}}),/SCOPE_DENIED/);
  }finally{await h.close();}
});

test('REM-R07 ordered admitted read-view intents and invocation counts fence segment consumption',async()=>{
  const h=await createCapacityHarness(1,developmentFixtureFlags);
  try{
    const f=h.fixtures[0]!,target=await upgradeSyntheticDevelopment(h,f);
    const connectors='/api/v1/admin/connectors',workspace='/api/v1/admin/workspaces/'+f.workspaceId;
    const connector=((await h.get(connectors)).items as Record<string,unknown>[]).find(row=>row.id===f.agentId);
    assert.ok(connector);
    const permissions=['READ_SOURCE','COMPUTE'];
    await h.update(connectors+'/'+f.agentId,{expectedRevision:connector.revision,permissionCeiling:permissions});
    await h.update(workspace,{expectedRevision:(await h.get(workspace)).revision,permissions});
    const token=await issueSyntheticToken(h,f);
    const accesses=[{read:['main.pjs']},{read:['index.html']}];
    const admitted=await syntheticMcp(h,f,token,'batch',{target,operationKey:'k2.'+Date.now()+'.'+crypto.randomUUID(),
      actions:accesses.map(access=>({tool:'execute_js',args:{js:'return 1;',access}}))});
    assert.equal(admitted.phase,'ADMITTED');
    const operationId=admitted.operationId;
    await h.browser(f,'poll',{waitMs:0});
    await h.browser(f,'reply',{operationId,phase:'RUNNING'});
    const send=(sequence:number,digest:string,kind='read-view')=>h.browser(f,'segment',{operationId,segment:{sequence,kind,digest}});
    const digests=accesses.map((access,index)=>createHash('sha256').update(JSON.stringify([target,access,[],index])).digest('hex'));
    await assert.rejects(send(0,digests[1]!),/SCOPE_DENIED/);
    await assert.rejects(send(0,'a'.repeat(64)),/SCOPE_DENIED/);
    await assert.rejects(send(0,digests[0]!,'source-publication'),/SCOPE_DENIED/);
    assert.equal((await send(0,digests[0]!)).sequence,0);
    await assert.rejects(send(0,digests[0]!),/CONFLICT/);
    await assert.rejects(send(1,digests[0]!),/SCOPE_DENIED/);
    assert.equal((await send(1,digests[1]!)).sequence,1);
    await assert.rejects(send(2,digests[1]!),/SCOPE_DENIED/);
    await h.browser(f,'reply',{operationId,phase:'SUCCEEDED',result:{operationId,status:'SUCCEEDED',effectState:'NONE'}});
  }finally{await h.close();}
});

test('REM-R07 forbidden kinds for the complete tool catalog and each batch action leave the durable permit unchanged',
  {timeout:120_000},async t=>{
    const h=await createCapacityHarness(1,{...developmentFixtureFlags,PROVIDER_WRITES_ENABLED:'true',NATIVE_ACTIONS_ENABLED:'true'},
      {entryPoint:'tests/fixtures/admission-delivery-runtime.ts'});
    try{
      const f=h.fixtures[0]!,target=await upgradeSyntheticDevelopment(h,f,2,1,{filePublicationVersion:1,resultPublicationVersion:1});
      const connectors='/api/v1/admin/connectors',workspace='/api/v1/admin/workspaces/'+f.workspaceId;
      const connector=((await h.get(connectors)).items as Record<string,unknown>[]).find(row=>row.id===f.agentId);
      assert.ok(connector);
      await h.update(connectors+'/'+f.agentId,{expectedRevision:connector.revision,permissionCeiling:[...v2Permissions]});
      await h.update(workspace,{expectedRevision:(await h.get(workspace)).revision,permissions:[...v2Permissions]});
      const token=await issueSyntheticToken(h,f);
      const hash='b'.repeat(64),path='scratch/fixture',access={read:['main.pjs']};
      const url='https://public.fixture.example.com/data';
      const inputs={
        read:{args:{files:[{path:'main.pjs'}]}},
        list_files:{args:{}},
        write:{args:{files:[{path,encoding:'utf8',content:'fixture',ifAbsent:true}]},first:'source-publication'},
        delete:{args:{paths:[{path,ifSha256:hash}]},first:'source-publication'},
        rename:{args:{moves:[{from:path,to:path+'-moved',ifSha256:hash,destination:'absent'}]},first:'source-publication'},
        page_eval:{args:{js:'return 1;'},first:'preview-effect'},
        page_refresh:{args:{intendedSourceRevision:hash},first:'preview-effect'},
        preview_diagnostics:{args:{}},
        set_viewport_size:{args:{reset:true},first:'preview-effect'},
        capture_page_image:{args:{},first:'capture'},
        execute_js:{args:{js:'return 1;',access},first:'read-view'},
        fetch_url:{args:{requests:[{url,path,ifAbsent:true}]},first:'public-get'},
        fetch_generator:{args:{generators:[{slug:'public-fixture',paths:['main.pjs']}]},first:'public-get'},
        generator_info:{args:{}},
        save_generator:{args:{intendedSourceRevision:hash,expectedSavedRevision:hash},first:'save'},
      } satisfies Record<BrowserToolV2,{args:Record<string,unknown>;first?:SegmentRequest['kind']}>;
      const history=(operationId:string)=>h.internal(h.registry,'/__fixture_segment_history',{operationId});
      const send=(operationId:string,kind:SegmentRequest['kind'],sequence=0,index=0,digest=hash)=>
        h.browser(f,'segment',{operationId,segment:{kind,sequence,digest},action:{index}});
      const denyKinds=async(operationId:string,first?:SegmentRequest['kind'])=>{
        const before=await history(operationId);
        assert.deepEqual(before.segments,[]);
        for(const kind of segmentKindSchema.options.filter(kind=>kind!==first))
          await assert.rejects(send(operationId,kind),before.exists?/SCOPE_DENIED/:/CANCELLED/);
        if(first)await assert.rejects(send(operationId,first,0,31),/SCOPE_DENIED/);
        if(first&&['read-view','public-get','public-post','save'].includes(first))
          await assert.rejects(send(operationId,first),/SCOPE_DENIED/);
        assert.deepEqual(await history(operationId),before,'Denied requests must not change the durable sequence, cursor, or windows.');
      };
      const check=async(tool:string,args:Record<string,unknown>,first?:SegmentRequest['kind'],batch=false)=>{
        const admitted=await syntheticMcp(h,f,token,tool,{target,...args,
          ...(tool==='workspace_status'?{}:{operationKey:`k2.${Date.now()}.${crypto.randomUUID()}`,waitMs:0})});
        assert.equal(admitted.phase,'ADMITTED',JSON.stringify(admitted));
        const operationId=String(admitted.operationId);
        const dispatched=await h.browser(f,'poll',{waitMs:0});
        assert.equal((dispatched.operations as Record<string,unknown>[])[0]?.operationId,operationId);
        await h.browser(f,'reply',{operationId,phase:'RUNNING'});
        try{
          assert.equal((await history(operationId)).exists,true);
          await denyKinds(operationId,first);
          if(first==='read-view'){
            const exact=createHash('sha256').update(JSON.stringify([target,access,[],...(batch?[0]:[])])).digest('hex');
            const dispatch=await h.internal(h.registry,'/__fixture_dispatch_input',{});
            const boundaries=dispatch.dispatchIntent as {deadlineMs:number};
            const original={...dispatch,operationDeadlineMs:boundaries.deadlineMs,leaseExpiresAt:Number(f.lease.expiresAt),
              segment:{kind:'read-view',sequence:0,digest:exact},actionIndex:0};
            const tryRegistry=(value:Record<string,unknown>)=>h.internal(h.registry,'/internal/v2/segment',value);
            const unchanged=await history(operationId);
            await assert.rejects(tryRegistry({...original,permissions:[]}),/SCOPE_DENIED/);
            await assert.rejects(tryRegistry({...original,bindingRevision:Number(dispatch.bindingRevision)+1}),/STALE_EPOCH/);
            await assert.rejects(tryRegistry({...original,epoch:Number(dispatch.epoch)+1}),/STALE_EPOCH/);
            await assert.rejects(tryRegistry({...original,props:{...dispatch.props as Record<string,unknown>,grantId:crypto.randomUUID()}}),/REVOKED|SCOPE_DENIED/);
            assert.deepEqual(await history(operationId),unchanged);
            assert.equal((await send(operationId,'read-view',0,0,exact)).sequence,0);
            const consumed=await history(operationId);
            assert.equal((consumed.segments as unknown[]).length,1);
            await assert.rejects(send(operationId,'read-view'),/CONFLICT/);
            assert.deepEqual(await history(operationId),consumed);
          }
        }finally{
          await h.browser(f,'reply',{operationId,phase:'CANCELLED',result:{operationId,status:'CANCELLED',effectState:'NONE',
            error:{code:'CANCELLED',message:'Synthetic authority test completed without invoking any action.',retryable:false,
              recovery:'Original fixture receipt retained.'}}});
        }
      };
      for(const tool of developmentToolNames){
        if(tool==='batch')continue;
        await t.test(tool,async()=>{
          if(tool==='operation_status'||tool==='cancel_operation'){
            const missing=crypto.randomUUID();
            const response=await syntheticMcp(h,f,token,tool,{target,operationId:missing,...(tool==='operation_status'?{waitMs:0}:{})},true);
            assert.equal(response.phase,'REJECTED');
            assert.equal((await history(missing)).exists,false);
            await denyKinds(missing);
          }else if(tool==='workspace_status')await check(tool,{verifySource:true});
          else{
            const fixture:{args:Record<string,unknown>;first?:SegmentRequest['kind']}=inputs[tool];
            await check(tool,fixture.args,fixture.first);
          }
        });
      }
      for(const name of Object.keys(inputs) as BrowserToolV2[]){
        if(name==='save_generator')continue;
        const action:{args:Record<string,unknown>;first?:SegmentRequest['kind']}=inputs[name];
        await t.test('batch '+name,()=>check('batch',{actions:[{tool:name,args:action.args}]},action.first,true));
      }
      await t.test('standalone POST',()=>check('fetch_url',{requests:[{method:'POST',url,
        path,body:'{}',ifAbsent:true}]},'public-post'));
    }finally{await h.close();}
  });

test('REM-R07 staged compute publication seals admitted paths after the same action read-view',async()=>{
  const h=await createCapacityHarness(1,developmentFixtureFlags);
  try{
    const f=h.fixtures[0]!,target=await upgradeSyntheticDevelopment(h,f,2);
    assert.equal(f.lease.segmentActionVersion,2);
    const connectors='/api/v1/admin/connectors',workspace='/api/v1/admin/workspaces/'+f.workspaceId;
    const connector=((await h.get(connectors)).items as Record<string,unknown>[]).find(row=>row.id===f.agentId);
    assert.ok(connector);
    const permissions=['COMPUTE','WRITE_SOURCE'];
    await h.update(connectors+'/'+f.agentId,{expectedRevision:connector.revision,permissionCeiling:permissions});
    await h.update(workspace,{expectedRevision:(await h.get(workspace)).revision,permissions});
    const token=await issueSyntheticToken(h,f),operationKey='k2.'+Date.now()+'.'+crypto.randomUUID();
    const destination='scratch/staged.txt',access={write:[destination],maxWrites:1};
    const {operationId}=await syntheticMcp(h,f,token,'execute_js',{target,operationKey,js:'return 1;',access});
    await h.browser(f,'poll',{waitMs:0});
    await h.browser(f,'reply',{operationId,phase:'RUNNING'});
    const send=(segment:Record<string,unknown>,action:Record<string,unknown>)=>h.browser(f,'segment',{operationId,segment,action});
    const publication={sequence:1,kind:'source-publication',digest:'a'.repeat(64)};
    const writes=[[destination,'b'.repeat(64)]],action={index:0,publication:{writes}};
    await assert.rejects(send({...publication,sequence:0},action),/SCOPE_DENIED/);
    const readView={sequence:0,kind:'read-view',digest:createHash('sha256').update(JSON.stringify([target,access,[]])).digest('hex')};
    assert.equal((await send(readView,{index:0})).sequence,0);
    await assert.rejects(send(publication,{index:0}),/SCOPE_DENIED/);
    await assert.rejects(send(publication,{...action,index:1}),/SCOPE_DENIED/);
    await assert.rejects(send(publication,{index:0,publication:{writes:[['scratch/other.txt',writes[0]![1]]]}}),/SCOPE_DENIED/);
    const permit=await send(publication,action);
    assert.equal(permit.sequence,1);
    assert.equal(permit.actionIndex,0);
    const payload=['staged-publication-v1',permit.planDigest,target,operationId,1,publication.digest,0,writes];
    assert.equal(permit.stageSeal,'v2:'+createHash('sha256').update(canonicalOperationJson(payload)).digest('hex'));
    await assert.rejects(send({...publication,sequence:2},action),/SCOPE_DENIED/);
    await h.browser(f,'reply',{operationId,phase:'SUCCEEDED',result:{operationId,status:'SUCCEEDED',effectState:'NONE'}});
  }finally{await h.close();}
});

test('REM-R07 mixed batch permit history cannot advance on cross-action substitutions',async()=>{
  const h=await createCapacityHarness(1,developmentFixtureFlags,{entryPoint:'tests/fixtures/admission-delivery-runtime.ts'});
  try{
    const f=h.fixtures[0]!,target=await upgradeSyntheticDevelopment(h,f,2,1);
    const connectorPath='/api/v1/admin/connectors',workspacePath='/api/v1/admin/workspaces/'+f.workspaceId;
    const connector=((await h.get(connectorPath)).items as Record<string,unknown>[]).find(row=>row.id===f.agentId);
    assert.ok(connector);
    const permissions=['READ_SOURCE','WRITE_SOURCE','COMPUTE','PREVIEW_CONTROL'];
    await h.update(connectorPath+'/'+f.agentId,{expectedRevision:connector.revision,permissionCeiling:permissions});
    await h.update(workspacePath,{expectedRevision:(await h.get(workspacePath)).revision,permissions});
    const token=await issueSyntheticToken(h,f),operationKey=`k2.${Date.now()}.${crypto.randomUUID()}`;
    const path='scratch/first',access={write:[path],maxWrites:1},readAccess={read:['index.html']};
    const source='a'.repeat(64),refresh={intendedSourceRevision:source};
    const admitted=await syntheticMcp(h,f,token,'batch',{target,operationKey,actions:[
      {tool:'read',args:{files:[{path:'main.pjs'}]}},
      {tool:'execute_js',args:{js:'return 1;',access}},
      {tool:'page_refresh',args:refresh},
      {tool:'execute_js',args:{js:'return 2;',access:readAccess}},
    ]});
    assert.equal(admitted.phase,'ADMITTED');
    const operationId=String(admitted.operationId);
    await h.browser(f,'poll',{waitMs:0});
    await h.browser(f,'reply',{operationId,phase:'RUNNING'});
    const dispatch=await h.internal(h.registry,'/__fixture_dispatch_input',{});
    const deadline=(dispatch.dispatchIntent as {deadlineMs:number}).deadlineMs;
    const stamp=(input:unknown)=>createHash('sha256').update(JSON.stringify(input)).digest('hex');
    const preview={intentDigest:stamp(['preview-intent-v1',target,2,'page_refresh',refresh]),
      invocationDigest:'b'.repeat(64),sourceRevision:source,previewEpoch:7};
    const previewDigest=(revision:string)=>stamp(['preview-execution-v1',target,operationId,2,preview.intentDigest,
      preview.invocationDigest,revision,preview.previewEpoch]);
    const putDigest='c'.repeat(64);
    const stages:Array<{kind:SegmentRequest['kind'];digest:string;index:number;action?:Record<string,unknown>}>= [
      {kind:'read-view',digest:stamp([target,access,[],1]),index:1},
      {kind:'source-publication',digest:putDigest,index:1,action:{publication:{writes:[[path,'d'.repeat(64)]]}}},
      {kind:'preview-effect',digest:previewDigest(source),index:2,action:{preview}},
      {kind:'read-view',digest:stamp([target,readAccess,[],3]),index:3},
    ];
    const history=()=>h.internal(h.registry,'/__fixture_segment_history',{operationId});
    const send=(segment:SegmentRequest,action:Record<string,unknown>)=>h.browser(f,'segment',{operationId,segment,action});
    const requestRegistry=(value:Record<string,unknown>)=>h.internal(h.registry,'/internal/v2/segment',value);
    for(const [sequence,{kind,digest,index,action:fields}] of stages.entries()){
      const segment={kind,digest,sequence},action={index,...fields};
      const before=await history();
      for(const other of segmentKindSchema.options.filter(option=>option!==kind))
        await assert.rejects(send({...segment,kind:other},{index}),/SCOPE_DENIED/);
      await assert.rejects(send(segment,{...action,index:0}),/SCOPE_DENIED/);
      await assert.rejects(send({...segment,sequence:sequence+1},action),/CONFLICT/);
      if(kind==='source-publication')
        await assert.rejects(send(segment,{index,publication:{writes:[['scratch/substituted','d'.repeat(64)]]}}),/SCOPE_DENIED/);
      else if(kind==='preview-effect'){
        const sourceRevision='f'.repeat(64);
        await assert.rejects(send({...segment,digest:previewDigest(sourceRevision)},{index,preview:{...preview,sourceRevision}}),/SCOPE_DENIED/);
      }else await assert.rejects(send({...segment,digest:'f'.repeat(64)},action),/SCOPE_DENIED/);
      const scope={...dispatch,operationDeadlineMs:deadline,leaseExpiresAt:Number(f.lease.expiresAt),segment,actionIndex:index};
      await assert.rejects(requestRegistry({...scope,permissions:[]}),/SCOPE_DENIED/);
      await assert.rejects(requestRegistry({...scope,bindingRevision:Number(dispatch.bindingRevision)+1}),/STALE_EPOCH/);
      await assert.rejects(requestRegistry({...scope,epoch:Number(dispatch.epoch)+1}),/STALE_EPOCH/);
      await assert.rejects(requestRegistry({...scope,props:{...dispatch.props as Record<string,unknown>,grantId:crypto.randomUUID()}}),/REVOKED|SCOPE_DENIED/);
      assert.deepEqual(await history(),before);
      const allowed=await send(segment,action);
      const after=await history();
      assert.equal(allowed.sequence,sequence);
      assert.equal(allowed.actionIndex,index);
      assert.deepEqual(after.windows,(before.windows as unknown[]).concat({issuedAt:allowed.issuedAt,expiresAt:allowed.expiresAt}));
      assert.deepEqual(after.segments,(before.segments as unknown[]).concat(segment));
      await assert.rejects(send(segment,action),/CONFLICT/);
      assert.deepEqual(await history(),after);
    }
    await h.browser(f,'reply',{operationId,phase:'CANCELLED',result:{operationId,status:'CANCELLED',effectState:'NONE',
      error:{code:'CANCELLED',message:'Synthetic permit test completed.',retryable:false,recovery:'Original fixture receipt retained.'}}});
  }finally{await h.close();}
});

test('REM-R07 negotiated preview permits bind the admitted action and exact invocation before sequence consumption',async()=>{
  const h=await createCapacityHarness(1,developmentFixtureFlags,{entryPoint:'tests/fixtures/admission-delivery-runtime.ts'});
  try{
    const f=h.fixtures[0]!,target=await upgradeSyntheticDevelopment(h,f,2,1);
    assert.equal(f.lease.previewIntentVersion,1);
    const workspace='/api/v1/admin/workspaces/'+f.workspaceId,connectors='/api/v1/admin/connectors';
    const connector=((await h.get(connectors)).items as Record<string,unknown>[]).find(row=>row.id===f.agentId);
    assert.ok(connector);
    await h.update(connectors+'/'+f.agentId,{expectedRevision:connector.revision,permissionCeiling:['PREVIEW_CONTROL']});
    await h.update(workspace,{expectedRevision:(await h.get(workspace)).revision,permissions:['PREVIEW_CONTROL']});
    const token=await issueSyntheticToken(h,f),operationKey='k2.'+Date.now()+'.'+crypto.randomUUID();
    const source='a'.repeat(64),actions=[{tool:'page_refresh',args:{intendedSourceRevision:source}},
      {tool:'set_viewport_size',args:{reset:true}}];
    const admitted=await syntheticMcp(h,f,token,'batch',{target,operationKey,actions});
    assert.equal(admitted.phase,'ADMITTED');
    const operationId=String(admitted.operationId),polled=await h.browser(f,'poll',{waitMs:0});
    assert.equal((polled.operations as Record<string,unknown>[])[0]?.previewIntentVersion,1);
    await h.browser(f,'reply',{operationId,phase:'RUNNING'});
    const stamp=(index:number)=>{const entry=actions[index]!;return {
      intentDigest:createHash('sha256').update(JSON.stringify(['preview-intent-v1',target,index,entry.tool,entry.args])).digest('hex'),
      invocationDigest:(index===0?'b':'c').repeat(64),sourceRevision:source,previewEpoch:7,
    };};
    const first=stamp(0),second=stamp(1);
    const digest=(index:number,preview:ReturnType<typeof stamp>,scope=operationId)=>createHash('sha256').update(JSON.stringify([
      'preview-execution-v1',target,scope,index,preview.intentDigest,preview.invocationDigest,preview.sourceRevision,preview.previewEpoch,
    ])).digest('hex');
    const send=(sequence:number,index:number,proof?:ReturnType<typeof stamp>,claimedHash='f'.repeat(64))=>
      h.browser(f,'segment',{operationId,segment:{sequence,kind:'preview-effect',digest:claimedHash},action:{index,...(proof?{preview:proof}:{})}});
    await assert.rejects(send(0,0),/SCOPE_DENIED/);
    await assert.rejects(send(0,1,second,digest(1,second)),/SCOPE_DENIED/);
    await assert.rejects(send(0,0,second,digest(0,second)),/SCOPE_DENIED/);
    const otherSource={...first,sourceRevision:'d'.repeat(64)};
    await assert.rejects(send(0,0,otherSource,digest(0,otherSource)),/SCOPE_DENIED/);
    await assert.rejects(send(0,0,first,digest(0,first,crypto.randomUUID())),/SCOPE_DENIED/);
    await assert.rejects(send(0,0,{...first,previewEpoch:8},digest(0,first)),/SCOPE_DENIED/);
    const permit=await send(0,0,first,digest(0,first));
    assert.equal(permit.sequence,0);
    assert.equal(permit.actionIndex,0);
    assert.equal(permit.digest,digest(0,first));
    await assert.rejects(send(0,0,first,digest(0,first)),/CONFLICT/);
    await assert.rejects(send(1,1,first,digest(1,first)),/SCOPE_DENIED/);
    assert.equal((await send(1,1,second,digest(1,second))).sequence,1);
    await h.browser(f,'reply',{operationId,phase:'SUCCEEDED',result:{operationId,status:'SUCCEEDED',effectState:'NONE'}});
  }finally{await h.close();}
});

test('REM-R07 file publication rejects substituted paths and bytes without consuming the original sequence',async()=>{
  const h=await createCapacityHarness(1,developmentFixtureFlags);
  try{
    const f=h.fixtures[0]!,target=await upgradeSyntheticDevelopment(h,f,2,undefined,{filePublicationVersion:1});
    assert.equal(f.lease.filePublicationVersion,1);
    const token=await issueSyntheticToken(h,f),operationKey='k2.'+Date.now()+'.'+crypto.randomUUID();
    const path='scratch/file-proof.txt',content='synthetic publication';
    const admitted=await syntheticMcp(h,f,token,'write',{target,operationKey,files:[{path,content,encoding:'utf8',ifAbsent:true}]});
    assert.equal(admitted.phase,'ADMITTED');
    const operationId=String(admitted.operationId),polled=await h.browser(f,'poll',{waitMs:0});
    assert.equal((polled.operations as Record<string,unknown>[])[0]?.filePublicationVersion,1);
    await h.browser(f,'reply',{operationId,phase:'RUNNING'});
    const digest=(value:string)=>createHash('sha256').update(value).digest('hex');
    const expectedLocalRevision='0:'+'a'.repeat(64);
    const proof={expectedLocalRevision,writes:[[path,digest(content)]]};
    const publish=(filePublication?:typeof proof,override?:string)=>h.browser(f,'segment',{operationId,
      segment:{sequence:0,kind:'source-publication',digest:override??digest(JSON.stringify([
        'write',null,expectedLocalRevision,filePublication?.writes??[],
      ]))},action:{index:0,...(filePublication?{filePublication}:{})}});
    await assert.rejects(publish(),/SCOPE_DENIED/);
    await assert.rejects(publish({...proof,writes:[['scratch/substituted.txt',digest(content)]]}),/SCOPE_DENIED/);
    await assert.rejects(publish({...proof,writes:[[path,digest('other bytes')]]}),/SCOPE_DENIED/);
    await assert.rejects(publish(proof,'f'.repeat(64)),/SCOPE_DENIED/);
    const granted=await publish(proof);
    assert.equal(granted.sequence,0);
    const payload=['file-publication-v1',granted.planDigest,target,operationId,0,granted.digest,0,null,expectedLocalRevision,null,proof.writes];
    assert.equal(granted.stageSeal,'v2:'+digest(canonicalOperationJson(payload)));
    await assert.rejects(publish(proof),/CONFLICT/);
    await h.browser(f,'reply',{operationId,phase:'SUCCEEDED',result:{operationId,status:'SUCCEEDED',effectState:'VERIFIED'}});
  }finally{await h.close();}
});

test('REM-R07 public import permits seal exact admitted results and retain the original privileged proof',async()=>{
  const h=await createCapacityHarness(1,developmentFixtureFlags);
  try{
    const f=h.fixtures[0]!;
    await h.browser(f,'release',{});
    const target=await upgradeSyntheticDevelopment(h,f,2,undefined,{
      filePublicationVersion:1,resultPublicationVersion:1,clientKind:'firefox-xpi',
    });
    assert.equal(f.lease.resultPublicationVersion,1);
    const workspace='/api/v1/admin/workspaces/'+f.workspaceId,connectors='/api/v1/admin/connectors';
    const connector=((await h.get(connectors)).items as Record<string,unknown>[]).find(row=>row.id===f.agentId);
    assert.ok(connector);
    const permissions=['FETCH_PUBLIC','WRITE_SOURCE'];
    await h.update(connectors+'/'+f.agentId,{expectedRevision:connector.revision,permissionCeiling:permissions});
    await h.update(workspace,{expectedRevision:(await h.get(workspace)).revision,permissions});
    const token=await issueSyntheticToken(h,f),operationKey='k2.'+Date.now()+'.'+crypto.randomUUID();
    const generators=[{slug:'public-demo',paths:['main.pjs']}];
    const admitted=await syntheticMcp(h,f,token,'fetch_generator',{target,operationKey,generators});
    assert.equal(admitted.phase,'ADMITTED');
    const operationId=String(admitted.operationId),polled=await h.browser(f,'poll',{waitMs:0});
    assert.equal((polled.operations as Record<string,unknown>[])[0]?.resultPublicationVersion,1);
    await h.browser(f,'reply',{operationId,phase:'RUNNING'});
    const digest=(value:string)=>createHash('sha256').update(value).digest('hex');
    const segment={sequence:1,kind:'source-publication',digest:'a'.repeat(64)};
    const proof={writes:[['imports/public-demo/main.pjs','b'.repeat(64)],['imports/public-demo/perch-receipt.json','c'.repeat(64)]],
      archives:[['public-demo','d'.repeat(64)]]};
    const send=(resultPublication?:typeof proof,index=0,sequence=segment.sequence)=>h.browser(f,'segment',{operationId,
      segment:{...segment,sequence},action:{index,...(resultPublication?{resultPublication}:{})}});
    await assert.rejects(send(proof,0,0),/SCOPE_DENIED/);
    await h.browser(f,'segment',{operationId,segment:{sequence:0,kind:'public-get',digest:digest(JSON.stringify(generators))},action:{index:0}});
    await assert.rejects(send(),/SCOPE_DENIED/);
    await assert.rejects(send(proof,1),/SCOPE_DENIED/);
    await assert.rejects(send({...proof,writes:[...proof.writes,['imports/public-demo/index.html','e'.repeat(64)]]}),/SCOPE_DENIED/);
    await assert.rejects(send({...proof,archives:[...proof.archives,['extra-slug','f'.repeat(64)]]}),/SCOPE_DENIED/);
    const granted=await send(proof);
    assert.equal(granted.sequence,1);
    const payload=['result-publication-v1',granted.planDigest,target,operationId,1,segment.digest,0,proof.writes,proof.archives];
    assert.equal(granted.stageSeal,'v2:'+digest(canonicalOperationJson(payload)));
    await assert.rejects(send(proof),/CONFLICT/);
    const journal=await h.browser(f,'storage-scope',{operationJournal:operationId});
    assert.deepEqual((journal.writePublication as Record<string,unknown>).seal,{
      actionIndex:0,planDigest:granted.planDigest,stageSeal:granted.stageSeal,
    });
    assert.deepEqual((journal.writePublication as Record<string,unknown>).window,{issuedAt:granted.issuedAt,expiresAt:granted.expiresAt});
    await h.browser(f,'reply',{operationId,phase:'SUCCEEDED',result:{operationId,status:'SUCCEEDED',effectState:'VERIFIED'}});
  }finally{await h.close();}
});

test('REM-R27 invalid PNG quality is rejected before creating a capture Operation or segment',async()=>{
  const h=await createCapacityHarness(1,developmentFixtureFlags);
  try{
    const f=h.fixtures[0]!,target=await upgradeSyntheticDevelopment(h,f,2);
    const token=await issueSyntheticToken(h,f);
    for(const args of [{format:'png',quality:0.8},{quality:0.8}]){
      for(const tool of ['capture_page_image','batch']){
        const operationKey='k2.'+Date.now()+'.'+crypto.randomUUID();
        const body=tool==='batch'?{actions:[{tool:'capture_page_image',args}]}:args;
        const outcome=await syntheticMcp(h,f,token,tool,{target,operationKey,...body},true);
        assert.equal(outcome.admissionOutcome,'REJECTED');
        assert.equal(outcome.operationId,null);
        assert.equal(outcome.effectState,'NONE');
        assert.equal((outcome.error as {code:string}).code,'INVALID_INPUT');
        const original=await syntheticMcp(h,f,token,'operation_status',{target,operationKey},true);
        assert.equal((original.error as {code:string}).code,'NOT_FOUND');
      }
    }
    assert.deepEqual((await h.browser(f,'poll',{waitMs:0})).operations,[]);
  }finally{await h.close();}
});

test('REM-R08 the Registry clamps the original segment to its exact shorter lease',async()=>{
  const h=await createCapacityHarness(1,developmentFixtureFlags,{entryPoint:'tests/fixtures/admission-delivery-runtime.ts'});
  try{
    const f=h.fixtures[0]!,target=await upgradeSyntheticDevelopment(h,f,2);
    const token=await issueSyntheticToken(h,f);
    const admitted=await syntheticMcp(h,f,token,'write',{target,operationKey:'k2.'+Date.now()+'.'+crypto.randomUUID(),
      files:[{path:'scratch/permit.txt',encoding:'utf8',content:'fixture',ifAbsent:true}]});
    const operationId=admitted.operationId;
    const ws=h.wns.get(h.wns.idFromName(f.workspaceId));
    await h.browser(f,'poll',{waitMs:0});
    await h.browser(f,'reply',{operationId,phase:'RUNNING'});
    const lease=await h.internal(ws,'/__fixture_narrow_lease',{remaining:4000});
    const history=()=>h.internal(h.registry,'/__fixture_segment_history',{operationId});
    const before=await history();
    await assert.rejects(h.browser(f,'segment',{operationId,action:{index:0},
      segment:{sequence:128,kind:'source-publication',digest:'a'.repeat(64)}}),/INVALID_INPUT/);
    assert.deepEqual(await history(),before);
    const permit=await h.browser(f,'segment',{operationId,action:{index:0},
      segment:{sequence:0,kind:'source-publication',digest:'a'.repeat(64)}});
    assert.equal(permit.operationId,operationId);
    assert.equal(permit.target,target);
    assert.equal(permit.kind,'source-publication');
    assert.equal(permit.expiresAt,lease.expiresAt);
    assert.ok(Number(permit.expiresAt)>Number(permit.issuedAt));
    assert.ok(Number(permit.expiresAt)-Number(permit.issuedAt)<=4000);
  }finally{await h.close();}
});
