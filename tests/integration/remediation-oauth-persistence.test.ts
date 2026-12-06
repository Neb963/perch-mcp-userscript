import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { approveSyntheticOfflineAccess, authorizeSyntheticOfflineAccess, refreshSyntheticSession, settleSyntheticOAuthTasks, type SyntheticOAuthSession } from '../fixtures/oauth-refresh-client.js';
import { createCapacityHarness } from './gateway-capacity-harness.js';
const admin='/api/v1/admin';
const base='https://capacity.test';

async function lifecycleFixture(bindings:Record<string,string>={},legacyCount=0){
  const h=await createCapacityHarness(legacyCount,{DEVELOPMENT_CONTRACT_V2_ENABLED:'true',DEVELOPMENT_CONTRACT_V2_EXECUTION_ENABLED:'true',...bindings},
    {entryPoint:'tests/fixtures/optimization-fault-runtime.ts',provisionLegacyConsent:false});
  try{
    const connector=await h.request(admin+'/connectors',{expectedRevision:(await h.get(admin+'/state')).revision,label:'SDK lifecycle fixture'});
    return {h,fixture:{agentId:String(connector.id),workspaceId:'',binding:{},lease:{},props:{},permissions:[]},
      grants:async()=>((await h.get(admin+'/grants')).items as Record<string,unknown>[]),
      token:(parameters:Record<string,string>,persistenceFault?:string)=>h.mf.dispatchFetch(base+'/token',{method:'POST',
        headers:{'Content-Type':'application/x-www-form-urlencoded',
          ...(persistenceFault?{'X-Synthetic-Token-Persistence-Fault':persistenceFault}:{})},body:new URLSearchParams(parameters)})};
  }catch(error){await h.close();throw error;}
}

const grantRecovery=admin+'/grants/recovery-metadata';
const sha256=(value:string)=>createHash('sha256').update(value).digest('hex');

test('REM-R23 current SDK authority denies provisional and unsealed Grants while preserving pre-hook consent',async()=>{
  const {h,fixture,grants,token}=await lifecycleFixture({REGISTRY_GRANT_BUDGET:'1'});
  try{
    const original=await authorizeSyntheticOfflineAccess(h,fixture);
    const [consent]=await grants();
    assert.ok(consent);
    const inventory=async()=>{
      const kv=await h.mf.getKVNamespace('OAUTH_KV');
      const keys=(await kv.list()).keys.map(key=>key.name).sort();
      return Promise.all(keys.map(async key=>({key:sha256(key),digest:sha256((await kv.get(key))??'')})));
    };
    const before=await inventory();
    const tools=()=>h.mf.dispatchFetch(original.resource,{method:'POST',headers:{Authorization:'Bearer '+original.accessToken,
      'Content-Type':'application/json','MCP-Protocol-Version':'2025-11-25',Accept:'application/json, text/event-stream'},
      body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/list'})});
    const setPhase=async(phase:string)=>{
      await h.internal(h.registry,'/__fixture_grant_lifecycle_phase',{grantId:consent.id,phase});
      await h.internal(h.registry,'/__fixture_restart',{});
    };
    assert.equal((await tools()).status,200);
    for(const phase of ['provisional','undated','exchanging']){
      await setPhase(phase);
      const denied=await tools();
      assert.equal(denied.status,403,phase);
      await denied.text();
      const refresh=await token({grant_type:'refresh_token',client_id:original.clientId,
        refresh_token:original.refreshToken,resource:original.resource});
      assert.equal(refresh.status,400,phase);
      assert.equal((await refresh.json() as {error?:unknown}).error,'invalid_grant');
      assert.deepEqual(await inventory(),before,phase);
      assert.equal((await grants())[0]?.id,consent.id);
    }
    await setPhase('pre-hook');
    assert.equal((await tools()).status,200);
    assert.deepEqual(await inventory(),before);
    const refreshed=await refreshSyntheticSession(h,original);
    assert.equal(refreshed.clientId,original.clientId);
    const [retained]=await grants();
    assert.equal(retained?.id,consent.id);
    assert.equal(retained?.expiresAt,null);
  }finally{await h.close();}
});

test('REM-R24 authorized recovery atomically fences real legacy and v2 Grants and retains their consent',async()=>{
  const secret='synthetic-recovery-'.padEnd(64,'r');
  const {h,fixture,grants,token}=await lifecycleFixture({RECOVERY_SECRET:secret,REGISTRY_GRANT_BUDGET:'2'},1);
  try{
    const legacy=h.fixtures[0]!;
    let legacySession=await authorizeSyntheticOfflineAccess(h,legacy);
    const v2Session=await authorizeSyntheticOfflineAccess(h,fixture);
    const authorizedLegacy=(await grants()).find(row=>row.clientId===legacySession.clientId);
    assert.ok(authorizedLegacy);
    legacy.props={grantId:authorizedLegacy.id,agentId:authorizedLegacy.agentId,workspaceId:authorizedLegacy.workspaceId,
      bindingRevision:authorizedLegacy.bindingRevision};
    const workspace=h.wns.get(h.wns.idFromName(legacy.workspaceId));
    await h.internal(workspace,'/__fixture_legacy_seed',{enabled:true});
    const operationId=String((await h.admit(legacy,'write',{path:'fixture.pjs',content:'synthetic'},true,['WRITE_SOURCE'])).operationId);
    const polled=await h.browser(legacy,'poll',{waitMs:0});
    assert.ok((polled.operations as Record<string,unknown>[]).some(operation=>operation.operationId===operationId));
    await h.browser(legacy,'reply',{operationId,phase:'RUNNING'});
    await h.internal(workspace,'/__fixture_legacy_seed',{enabled:false});
    const before=(await grants()).filter(row=>[legacySession.clientId,v2Session.clientId].includes(String(row.clientId)));
    assert.equal(before.length,2);
    const pairing=h.syntheticPairing();
    const recoveryBody={recoverySecret:secret,browserInstallationId:'synthetic-recovery-new-installation'};
    await h.internal(h.registry,'/__fixture_faults',{sqlPattern:'INSERT INTO registry_entity_v1 VALUES',sqlSkip:1,sqlFailures:1});
    await assert.rejects(h.request(admin+'/recover',recoveryBody,''),(error:{status?:number})=>error.status===503);
    assert.deepEqual((await grants()).filter(row=>before.some(original=>original.id===row.id)),before);
    legacySession=await refreshSyntheticSession(h,legacySession);

    const recovered=await h.request(admin+'/recover',recoveryBody,'');
    const credential=String(recovered.adminCredential);
    assert.notEqual(credential,pairing.adminCredential);
    assert.notEqual(recovered.executionCredential,pairing.executionCredential);
    assert.equal(recovered.paused,true);
    const read=async(path:string)=>{
      const response=await h.mf.dispatchFetch(base+path,{headers:{Authorization:'Bearer '+credential}});
      assert.equal(response.status,200);
      return await response.json() as Record<string,unknown>;
    };
    const after=(await read(admin+'/grants')).items as Record<string,unknown>[];
    for(const original of before){
      const revoked=after.find(row=>row.id===original.id)!;
      assert.equal(revoked.state,'revoked');
      assert.equal(revoked.revocationCause,'CREDENTIAL_RECOVERY');
      for(const field of ['clientId','permissions','agentId','audience','workspaceId','bindingRevision','credentialEpoch','expiresAt'])
        assert.deepEqual(revoked[field],original[field],field);
      assert.equal(revoked.sdkGrantId,undefined);
      assert.equal(typeof revoked.revokedAt,'number');
    }
    const inspect=()=>h.internal(h.registry,'/__fixture_grant_recovery',{action:'snapshot'});
    const observed=await inspect();
    assert.deepEqual(observed.credentials,[{credentialEpoch:1,browserInstallationId:pairing.browserInstallationId,
      adminHash:sha256(pairing.adminCredential),executionHash:sha256(pairing.executionCredential),
      recoveredAt:(observed.credentials as Record<string,unknown>[])[0]!.recoveredAt}]);
    assert.deepEqual(observed.quota,[]);
    assert.equal((await read(grantRecovery)).credentialEpoch,2);
    await assert.rejects(h.request(admin+'/recover',recoveryBody,''),(error:{status?:number})=>error.status===409);
    assert.deepEqual((await inspect()).core,observed.core);
    assert.deepEqual((await inspect()).credentials,observed.credentials);
    assert.equal((await h.mf.dispatchFetch(base+admin+'/grants',{headers:{Authorization:'Bearer '+pairing.adminCredential}})).status,401);
    await assert.rejects(h.executionRequest('/api/v1/tab/claim',{workspaceId:legacy.workspaceId,binding:legacy.binding,
      tabInstanceId:'old-installation',adapterVersion:'1'}),(error:{status?:number})=>error.status===401);
    await assert.rejects(h.browser(legacy,'poll',{waitMs:0}),(error:{status?:number})=>typeof error.status==='number'&&error.status>=400);
    await assert.rejects(h.browser(legacy,'reply',{operationId,phase:'RUNNING'}),(error:{status?:number})=>error.status===403);
    await h.browser(legacy,'reply',{operationId,phase:'UNKNOWN',result:{operationId,status:'UNKNOWN',effectState:'POSSIBLE',
      error:{code:'EFFECT_UNKNOWN',message:'Synthetic interrupted publication',retryable:false,recovery:'Inspect the original fixture.'}}});
    assert.equal((await h.status(legacy,operationId)).status,'UNKNOWN');
    for(const session of [legacySession,v2Session]){
      const old=await h.mf.dispatchFetch(session.resource,{method:'POST',headers:{Authorization:'Bearer '+session.accessToken,
        'Content-Type':'application/json','MCP-Protocol-Version':'2025-11-25'},
        body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/list'})});
      assert.ok(old.status===401||old.status===403,`Old access authority must be denied, received ${old.status}.`);
      const renewal=await token({grant_type:'refresh_token',client_id:session.clientId,refresh_token:session.refreshToken,resource:session.resource});
      assert.equal(renewal.status,400);
      assert.equal((await renewal.json() as {error?:unknown}).error,'invalid_grant');
    }
    const operator={...h,get:read,request:((path,body,auth=credential,method='POST',key=crypto.randomUUID())=>
      h.request(path,body,auth,method,key)) as typeof h.request};
    await operator.request(admin+'/pause',{expectedRevision:(await read(admin+'/state')).policyRevision,paused:false});
    const current=await authorizeSyntheticOfflineAccess(operator,fixture);
    assert.equal(current.resource,v2Session.resource);
    const currentGrant=((await read(admin+'/grants')).items as Record<string,unknown>[]).find(row=>row.clientId===current.clientId)!;
    assert.equal(currentGrant.credentialEpoch,2);
    assert.equal(currentGrant.state,'active');
  }finally{await h.close();}
});

test('REM-R24 historical recovery repairs only proven superseded metadata in restartable bounded batches',async()=>{
  const secret='synthetic-recovery-after-repair-'.padEnd(64,'r');
  const {h,fixture,grants,token}=await lifecycleFixture({REGISTRY_GRANT_BUDGET:'1',RECOVERY_SECRET:secret});
  try{
    const old=await authorizeSyntheticOfflineAccess(h,fixture);
    const [original]=await grants();
    assert.ok(original);
    const inspect=(action:'snapshot'|'older-recovery'='snapshot')=>
      h.internal(h.registry,'/__fixture_grant_recovery',{action,grantId:original.id});
    const initial=await inspect('older-recovery');
    await h.internal(h.registry,'/__fixture_restart',{});
    await h.internal(h.registry,'/__fixture_alarm',{});
    const current=await authorizeSyntheticOfflineAccess(h,fixture);
    const currentGrant=(await grants()).find(row=>row.clientId===current.clientId)!;
    const item=(rows:Record<string,unknown>[],id:unknown)=>rows.find(row=>row.id===id)!;
    const projected=await grants();
    assert.equal(item(projected,original.id).credentialStatus,'SUPERSEDED');
    assert.equal(item(projected,'fixture-recovery-068').credentialStatus,'UNVERIFIED');
    assert.equal(item(projected,'fixture-recovery-069').credentialStatus,'UNVERIFIED');
    assert.equal(currentGrant.credentialStatus,undefined);
    const oldAccess=await h.mf.dispatchFetch(old.resource,{method:'POST',headers:{Authorization:'Bearer '+old.accessToken,
      'Content-Type':'application/json','MCP-Protocol-Version':'2025-11-25'},
      body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/list'})});
    assert.equal(oldAccess.status,403);
    const kv=await h.mf.getKVNamespace('OAUTH_KV');
    const sdkSnapshot=async()=>{
      const keys=(await kv.list({prefix:'grant:'})).keys.map(key=>key.name).sort();
      return Promise.all(keys.map(async key=>({key,contents:await kv.get(key)})));
    };
    const sdkBefore=await sdkSnapshot();
    assert.equal(sdkBefore.length,2);
    const request=(scanned:number,epoch=2)=>h.request(grantRecovery,{expectedCredentialEpoch:epoch,expectedScanned:scanned});
    await assert.rejects(h.request(grantRecovery,{expectedCredentialEpoch:2,expectedScanned:0},''),(error:{status?:number})=>error.status===401);
    await assert.rejects(request(0,1),(error:{status?:number})=>error.status===409);
    assert.deepEqual(await h.get(grantRecovery),{credentialEpoch:2,scanned:0,revoked:0,complete:false});
    const first=await request(0);
    assert.deepEqual(first,{credentialEpoch:2,scanned:64,revoked:63,complete:false});
    assert.deepEqual(await request(0),first);
    await h.internal(h.registry,'/__fixture_restart',{});
    const beforeFault=await inspect();
    await h.internal(h.registry,'/__fixture_faults',{sqlPattern:'INSERT INTO registry_entity_v1 VALUES',sqlSkip:1,sqlFailures:1});
    await assert.rejects(request(64),(error:{status?:number})=>error.status===503);
    assert.deepEqual(await h.get(grantRecovery),first);
    assert.deepEqual(await inspect(),beforeFault);
    const completed=await request(64);
    assert.deepEqual(completed,{credentialEpoch:2,scanned:72,revoked:69,complete:true});
    assert.deepEqual(await request(64),completed);
    const final=await inspect();
    assert.deepEqual(final.credentials,[]);
    const {revision:_,...installed}=final.core as Record<string,unknown>;
    const {revision:__,...before}=initial.core as Record<string,unknown>;
    assert.deepEqual(installed,before);
    const raw=final.grants as Record<string,unknown>[],historical=initial.grants as Record<string,unknown>[];
    assert.deepEqual(item(raw,'fixture-recovery-068'),item(historical,'fixture-recovery-068'));
    assert.deepEqual(item(raw,'fixture-recovery-069'),item(historical,'fixture-recovery-069'));
    const {revision:_r,state:_s,revocationCause,revokedAt,...retained}=item(raw,original.id);
    const {revision:_or,state:_os,...originalRecord}=item(historical,original.id);
    assert.equal(revocationCause,'SUPERSEDED_CREDENTIAL_EPOCH');
    assert.equal(typeof revokedAt,'number');
    assert.deepEqual(retained,originalRecord);
    assert.deepEqual((await grants()).find(row=>row.id===currentGrant.id),currentGrant);
    await h.internal(h.registry,'/__fixture_faults',{now:Date.now()+8*86_400_000});
    await h.internal(h.registry,'/__fixture_alarm',{});
    assert.deepEqual(await sdkSnapshot(),sdkBefore);
    assert.deepEqual((await inspect()).grants,raw);
    await h.internal(h.registry,'/__fixture_faults',{now:Date.now()});
    const oldRenewal=await token({grant_type:'refresh_token',client_id:old.clientId,refresh_token:old.refreshToken,resource:old.resource});
    assert.equal(oldRenewal.status,400);
    assert.deepEqual(await sdkSnapshot(),sdkBefore);
    assert.ok((await refreshSyntheticSession(h,current)).refreshToken);
    const recovered=await h.request(admin+'/recover',{recoverySecret:secret,browserInstallationId:'synthetic-recovered-after-repair'},'');
    const next=await inspect();
    assert.equal((next.core as Record<string,unknown>).credentialEpoch,3);
    const read=await h.mf.dispatchFetch(base+admin+'/grants',{headers:{Authorization:'Bearer '+recovered.adminCredential}});
    assert.equal(read.status,200);
    const future=item((await read.json() as {items:Record<string,unknown>[]}).items,'fixture-recovery-069');
    assert.equal(future.credentialEpoch,3);
    assert.equal(future.credentialStatus,'UNVERIFIED');
    assert.ok(!(next.quota as {key:string}[]).some(row=>row.key==='grant/fixture-recovery-069'));
  }finally{await h.close();}
});

test('REM-R23 pending codes do not consume consent and concurrent SDK exchanges reserve the one active slot',async()=>{
  const {h,fixture,grants,token}=await lifecycleFixture({REGISTRY_GRANT_BUDGET:'1'});
  try{
    const approvals=await Promise.all([approveSyntheticOfflineAccess(h,fixture),approveSyntheticOfflineAccess(h,fixture)]);
    const parameters=await Promise.all(approvals.map(async approval=>{
      const completed=await approval.complete();
      assert.equal(completed.status,302);
      const code=new URL(completed.headers.get('location')!).searchParams.get('code');
      assert.ok(code);
      return {grant_type:'authorization_code',code,redirect_uri:'https://client.test/callback',client_id:approval.clientId,
        code_verifier:approval.verifier,resource:approval.resource};
    }));
    const results=await Promise.all(parameters.map(parameter=>token(parameter)));
    assert.deepEqual(results.map(result=>result.status).sort(),[200,503]);
    const issuedIndex=results.findIndex(result=>result.status===200),deferredIndex=1-issuedIndex;
    assert.equal((await results[deferredIndex]!.json() as {error:string}).error,'temporarily_unavailable');
    const consent=(await grants()).find(row=>row.clientId===parameters[issuedIndex]!.client_id);
    assert.ok(consent);
    assert.equal(typeof consent.sdkTokenSealedAt,'number');
    const pending=(await grants()).find(row=>row.clientId===parameters[deferredIndex]!.client_id);
    assert.ok(pending);
    assert.equal(pending.authorizationCodeExchangeStarted,undefined);
    const kv=await h.mf.getKVNamespace('OAUTH_KV');
    assert.equal((await kv.list({prefix:'token:'})).keys.length,1);
    const {refresh_token}=await results[issuedIndex]!.json() as {refresh_token:string};
    assert.equal((await token({token:refresh_token,token_type_hint:'refresh_token',client_id:parameters[issuedIndex]!.client_id})).status,200);
    const retried=await token(parameters[deferredIndex]!);
    assert.equal(retried.status,200);
    assert.equal((await kv.list({prefix:'token:'})).keys.length,1);
    assert.equal(typeof (await grants()).find(row=>row.id===pending.id)?.sdkTokenSealedAt,'number');
  }finally{await h.close();}
});

test('REM-R23 bounded Grant quota projection resumes after a cold Registry restart and follows older writes',async()=>{
  const {h,fixture,grants}=await lifecycleFixture({REGISTRY_GRANT_BUDGET:'1'});
  try{
    const snapshot=(action:'seed'|'status'|'legacy-write')=>h.internal(h.registry,'/__fixture_grant_quota_history',{action});
    const original=await snapshot('seed');
    assert.equal(original.count,130);
    const approved=await approveSyntheticOfflineAccess(h,fixture);
    assert.equal((await approved.complete()).status,503);
    assert.equal((await snapshot('status')).cursor,'grant/fixture-quota-history-063');
    assert.equal((await approved.complete()).status,503);
    assert.equal((await snapshot('status')).cursor,'grant/fixture-quota-history-127');
    await h.internal(h.registry,'/__fixture_restart',{});
    await h.internal(h.registry,'/__fixture_alarm',{});
    const ready=await snapshot('status');
    assert.equal(ready.ready,true);
    assert.equal(ready.count,130);
    assert.equal(ready.digest,original.digest);
    const pending=await approved.complete();
    assert.equal(pending.status,302);
    await snapshot('legacy-write');
    const next=await approveSyntheticOfflineAccess(h,fixture);
    const denied=await next.complete();
    assert.equal(denied.status,429);
    assert.match(await denied.text(),/QUOTA_EXCEEDED/);
    assert.ok((await grants()).some(row=>row.id==='fixture-legacy-active'));
    assert.equal((await snapshot('status')).digest,original.digest);
  }finally{await h.close();}
});

test('REM-R23 the cold alarm reclaims one hundred abandoned code reservations without accepting the old code',
  {timeout:90_000},async()=>{
    const {h,fixture,grants,token}=await lifecycleFixture({REGISTRY_GRANT_BUDGET:'1'});
    try{
      let first:Record<string,string>|undefined;
      let clientId:string|undefined;
      for(let index=0;index<100;index++){
        const approval=await approveSyntheticOfflineAccess(h,fixture,index%10===0?undefined:clientId,index%2===0?base:undefined);
        clientId=approval.clientId;
        const completed=await approval.complete();
        assert.equal(completed.status,302,`Reservation ${index+1} must be independent of active consent.`);
        const code=new URL(completed.headers.get('location')!).searchParams.get('code');
        assert.ok(code);
        first??={grant_type:'authorization_code',code,redirect_uri:'https://client.test/callback',client_id:approval.clientId,
          code_verifier:approval.verifier,resource:approval.resource};
      }
      assert.equal((await grants()).length,100);
      await h.internal(h.registry,'/__fixture_restart',{});
      await h.internal(h.registry,'/__fixture_faults',{now:Date.now()+360_001});
      await h.internal(h.registry,'/__fixture_alarm',{});
      assert.equal((await grants()).length,0);
      await h.internal(h.registry,'/__fixture_faults',{now:Date.now()});
      const expired=await token(first!);
      assert.equal(expired.status,400);
      assert.equal((await expired.json() as {error:string}).error,'invalid_grant');
      const session=await authorizeSyntheticOfflineAccess(h,fixture);
      assert.ok(session.expiresIn>=60);
      assert.equal((await grants()).length,1);
    }finally{await h.close();}
  });

test('REM-R23 the due projection survives cold replay and independently discovers reservations from older writers',async()=>{
  const {h,fixture,grants}=await lifecycleFixture();
  try{
    const snapshot=async(action:'seed'|'status'|'legacy-due-write',deadline?:number)=>
      await h.internal(h.registry,'/__fixture_grant_quota_history',{action,deadline}) as {
        count:number;digest:string;due:{cursor:string|null;projected:number;dirty:number};
      };
    const approval=await approveSyntheticOfflineAccess(h,fixture);
    assert.equal((await approval.complete()).status,302);
    const now=Date.now()+3_600_000;
    await h.internal(h.registry,'/__fixture_faults',{now,clearAlarm:true});
    const original=await snapshot('seed');
    assert.equal(original.count,130);
    assert.equal((await h.internal(h.registry,'/__fixture_alarm',{})).ok,true);
    assert.equal((await snapshot('status')).due.projected,64);
    await h.internal(h.registry,'/__fixture_restart',{});
    assert.equal((await h.internal(h.registry,'/__fixture_alarm',{})).ok,true);
    assert.equal((await snapshot('status')).due.projected,128);
    assert.equal((await h.internal(h.registry,'/__fixture_alarm',{})).ok,true);
    assert.deepEqual((await snapshot('status')).due,{cursor:null,projected:130,dirty:0});
    assert.equal((await snapshot('status')).digest,original.digest);

    const deadline=now+120_000;
    assert.deepEqual((await snapshot('legacy-due-write',deadline)).due,{cursor:null,projected:130,dirty:2});
    assert.equal((await h.internal(h.registry,'/__fixture_alarm',{})).ok,true);
    assert.deepEqual((await snapshot('status')).due,{cursor:null,projected:132,dirty:0});
    await h.internal(h.registry,'/__fixture_restart',{});
    await h.internal(h.registry,'/__fixture_faults',{now:deadline+1});
    assert.equal((await h.internal(h.registry,'/__fixture_alarm_if_due',{})).fired,true);
    const retained=await grants();
    assert.ok(!retained.some(grant=>grant.id==='fixture-older-provisional'));
    assert.ok(retained.some(grant=>grant.id==='fixture-epoch-unverified'&&grant.credentialStatus==='UNVERIFIED'));
    assert.deepEqual((await snapshot('status')).due,{cursor:null,projected:131,dirty:0});
    assert.equal((await snapshot('status')).digest,original.digest);
  }finally{await h.close();}
});

test('REM-R23 the cold alarm seals a persisted SDK exchange after its first lifecycle callback failed',async()=>{
  const {h,fixture,grants,token}=await lifecycleFixture();
  try{
    const approval=await approveSyntheticOfflineAccess(h,fixture);
    const completed=await approval.complete();
    assert.equal(completed.status,302);
    const callback=new URL(completed.headers.get('location')!);
    await h.internal(h.registry,'/__fixture_faults',{failBeforePath:'/internal/oauth/exchange-seal'});
    const response=await token({grant_type:'authorization_code',code:callback.searchParams.get('code')!,
      redirect_uri:'https://client.test/callback',client_id:approval.clientId,code_verifier:approval.verifier,resource:approval.resource});
    assert.equal(response.status,503);
    const reply=await response.json() as {error?:unknown;access_token?:unknown};
    assert.equal(reply.error,'temporarily_unavailable');
    assert.equal(reply.access_token,undefined);
    const [before]=await grants();
    assert.equal(before?.authorizationCodeExchangeStarted,true);
    assert.equal(before?.sdkTokenSealedAt,undefined);
    const kv=await h.mf.getKVNamespace('OAUTH_KV');
    assert.equal((await kv.list({prefix:'grant:'})).keys.length,1);
    assert.equal((await kv.list({prefix:'token:'})).keys.length,1);
    await h.internal(h.registry,'/__fixture_restart',{});
    await h.internal(h.registry,'/__fixture_faults',{now:Date.now()+5000});
    assert.equal((await h.internal(h.registry,'/__fixture_alarm_if_due',{})).fired,true);
    const [sealed]=await grants();
    assert.equal(sealed?.id,before?.id);
    assert.equal(typeof sealed?.sdkTokenSealedAt,'number');
    assert.equal(sealed?.sdkTokenGeneration,undefined);
    assert.equal((await kv.list({prefix:'token:'})).keys.length,1);
  }finally{await h.close();}
});

const sdkWriteBoundaries=['before-grant','after-grant','before-token','after-token'] as const;
test('REM-R23 ambiguous initial SDK puts retain their authority fence and require positive reconciliation',async(t)=>{
  for(const boundary of sdkWriteBoundaries)await t.test(boundary,async()=>{
    const {h,fixture,grants,token}=await lifecycleFixture({REGISTRY_GRANT_BUDGET:'1'});
    try{
      const approval=await approveSyntheticOfflineAccess(h,fixture);
      const completed=await approval.complete();
      assert.equal(completed.status,302);
      const code=new URL(completed.headers.get('location')!).searchParams.get('code');
      assert.ok(code);
      const request={grant_type:'authorization_code',code,redirect_uri:'https://client.test/callback',
        client_id:approval.clientId,code_verifier:approval.verifier,resource:approval.resource};
      await h.internal(h.registry,'/__fixture_faults',{failBeforePath:'/internal/oauth/token-authorize'});
      assert.equal((await token(request)).status,503);
      assert.equal((await grants())[0]?.authorizationCodeExchangeStarted,undefined);
      const failed=await token(request,boundary);
      assert.equal(failed.status,503);
      const reply=await failed.json() as {error?:unknown;access_token?:unknown;refresh_token?:unknown};
      assert.equal(reply.error,'temporarily_unavailable');
      assert.equal(reply.access_token,undefined);
      assert.equal(reply.refresh_token,undefined);
      const kv=await h.mf.getKVNamespace('OAUTH_KV');
      const grantKeys=(await kv.list({prefix:'grant:'})).keys;
      assert.equal(grantKeys.length,1);
      const stored=await kv.get(grantKeys[0]!.name,'json') as {authCodeWrappedKey?:unknown};
      assert.equal(stored.authCodeWrappedKey!==undefined,boundary==='before-grant');
      const complete=boundary==='after-token';
      assert.equal((await kv.list({prefix:'token:'})).keys.length,complete?1:0);
      const [original]=await grants();
      assert.equal(original?.authorizationCodeExchangeStarted,true);
      assert.equal(original?.sdkTokenSealedAt,undefined);
      await h.internal(h.registry,'/__fixture_restart',{});
      await h.internal(h.registry,'/__fixture_faults',{now:Date.now()+300_001});
      await h.internal(h.registry,'/__fixture_alarm',{});
      const [retained]=await grants();
      assert.equal(retained?.id,original?.id);
      assert.equal(retained?.state,'active');
      assert.equal(retained?.authorizationCodeExchangeStarted,true);
      assert.equal(typeof retained?.sdkTokenSealedAt,complete?'number':'undefined');
      const another=await approveSyntheticOfflineAccess(h,fixture);
      const cap=await another.complete();
      assert.equal(cap.status,complete?429:302);
      if(!complete){
        const nextCode=new URL(cap.headers.get('location')!).searchParams.get('code');
        assert.ok(nextCode);
        const withheld=await token({grant_type:'authorization_code',code:nextCode,redirect_uri:request.redirect_uri,
          client_id:another.clientId,code_verifier:another.verifier,resource:another.resource});
        assert.equal(withheld.status,503);
      }
      assert.equal((await kv.list({prefix:'token:'})).keys.length,complete?1:0);
    }finally{await h.close();}
  });
});

test('REM-R23 refresh write interruption leaves the same consent recoverable through the pinned SDK',async(t)=>{
  for(const boundary of sdkWriteBoundaries)await t.test(boundary,async()=>{
    const {h,fixture,grants,token}=await lifecycleFixture();
    try{
      const original=await authorizeSyntheticOfflineAccess(h,fixture);
      const [consent]=await grants();
      const failed=await token({grant_type:'refresh_token',client_id:original.clientId,
        refresh_token:original.refreshToken,resource:original.resource},boundary);
      assert.equal(failed.status,503);
      const reply=await failed.json() as {error?:unknown;access_token?:unknown;refresh_token?:unknown};
      assert.equal(reply.error,'temporarily_unavailable');
      assert.equal(reply.access_token,undefined);
      assert.equal(reply.refresh_token,undefined);
      assert.deepEqual(await grants(),[consent]);
      const renewed=await refreshSyntheticSession(h,original);
      assert.equal(renewed.clientId,original.clientId);
      assert.equal(renewed.resource,original.resource);
      const [same]=await grants();
      assert.equal(same?.id,consent?.id);
      assert.equal(same?.state,'active');
      assert.equal(same?.expiresAt,consent?.expiresAt);
    }finally{await h.close();}
  });
});

test('REM-R23 verified refresh revocation commits the Registry fence before SDK cleanup',async()=>{
  const {h,fixture,grants,token}=await lifecycleFixture();
  try{
    const original=await authorizeSyntheticOfflineAccess(h,fixture);
    const revoke=(value:string,hint:string)=>token({token:value,token_type_hint:hint,client_id:original.clientId});
    const [active]=await grants();
    assert.equal(active?.state,'active');
    assert.equal((await revoke('fixture-unknown-token','refresh_token')).status,200);
    assert.equal((await revoke(original.accessToken,'access_token')).status,200);
    assert.equal((await grants())[0]?.state,'active');
    const refreshed=await refreshSyntheticSession(h,original);
    const kv=await h.mf.getKVNamespace('OAUTH_KV');
    await h.internal(h.registry,'/__fixture_faults',{failBeforePath:'/internal/oauth/revoke-before'});
    const refused=await revoke(refreshed.refreshToken,'refresh_token');
    assert.equal(refused.status,503);
    assert.equal((await refused.json() as {error:string}).error,'temporarily_unavailable');
    assert.equal((await grants())[0]?.state,'active');
    assert.equal((await kv.list({prefix:'grant:'})).keys.length,1);
    assert.equal((await revoke(refreshed.refreshToken,'refresh_token')).status,200);
    const [revoked]=await grants();
    assert.equal(revoked?.id,active?.id);
    assert.equal(revoked?.state,'revoked');
    assert.equal(revoked?.sdkCleanupPending,true);
    assert.equal((await kv.list({prefix:'grant:'})).keys.length,0);
    assert.equal((await kv.list({prefix:'token:'})).keys.length,0);
    await h.internal(h.registry,'/__fixture_faults',{now:Date.now()+61_001});
    assert.equal((await h.internal(h.registry,'/__fixture_alarm_if_due',{})).fired,true);
    assert.equal((await grants())[0]?.sdkCleanupPending,undefined);
  }finally{await h.close();}
});

test('REM-R23 verified code replay fences the original Grant before SDK cleanup and recovers a lost acknowledgement',async()=>{
  const {h,fixture,grants,token}=await lifecycleFixture();
  try{
    const approval=await approveSyntheticOfflineAccess(h,fixture);
    const completed=await approval.complete();
    assert.equal(completed.status,302);
    const code=new URL(completed.headers.get('location')!).searchParams.get('code');
    assert.ok(code);
    const exchange=()=>token({grant_type:'authorization_code',code,redirect_uri:'https://client.test/callback',
      client_id:approval.clientId,code_verifier:approval.verifier,resource:approval.resource});
    const issued=await exchange();
    assert.equal(issued.status,200);
    const [active]=await grants();
    assert.ok(active);
    const kv=await h.mf.getKVNamespace('OAUTH_KV');
    const snapshot=async()=>{
      const {keys}=await kv.list({prefix:'grant:'});
      return Promise.all(keys.map(async ({name})=>({name,body:await kv.get(name)})));
    };
    const retained=await snapshot();
    assert.equal(retained.length,1);
    await h.internal(h.registry,'/__fixture_faults',{failBeforePath:'/internal/oauth/revoke-before'});
    const refused=await exchange();
    assert.equal(refused.status,503);
    assert.equal((await refused.json() as {error:string}).error,'temporarily_unavailable');
    assert.deepEqual(await snapshot(),retained);
    assert.deepEqual(await grants(),[active]);
    await h.internal(h.registry,'/__fixture_faults',{failBeforePath:'/internal/oauth/revoke-after'});
    const lost=await exchange();
    assert.equal(lost.status,503);
    assert.equal((await lost.json() as {error:string}).error,'temporarily_unavailable');
    const [revoked]=await grants();
    assert.equal(revoked?.id,active.id);
    assert.equal(revoked?.state,'revoked');
    assert.equal(revoked?.revocationCause,'SDK_AUTHORIZATION_CODE_REPLAY');
    assert.equal(revoked?.sdkCleanupPending,true);
    assert.deepEqual(await snapshot(),[]);
    assert.equal((await kv.list({prefix:'token:'})).keys.length,0);
    await h.internal(h.registry,'/__fixture_restart',{});
    const now=Date.now();
    for(const offset of [2_000,63_001]){
      await h.internal(h.registry,'/__fixture_faults',{now:now+offset});
      assert.equal((await h.internal(h.registry,'/__fixture_alarm_if_due',{})).fired,true);
    }
    assert.equal((await grants())[0]?.sdkCleanupPending,undefined);
    assert.equal((await grants())[0]?.revocationCause,'SDK_AUTHORIZATION_CODE_REPLAY');
    assert.equal((await exchange()).status,400);
  }finally{await h.close();}
});

test('REM-R23 an abandoned pre-SDK authorization reservation expires after restart and recovers quota',async()=>{
  const h=await createCapacityHarness(0,{DEVELOPMENT_CONTRACT_V2_ENABLED:'true',DEVELOPMENT_CONTRACT_V2_EXECUTION_ENABLED:'true',
    REGISTRY_GRANT_BUDGET:'1'},{entryPoint:'tests/fixtures/optimization-fault-runtime.ts'});
  try{
    const connector=await h.request(admin+'/connectors',{expectedRevision:(await h.get(admin+'/state')).revision,label:'Reservation fixture'});
    const fixture={agentId:String(connector.id),workspaceId:'',binding:{},lease:{},props:{},permissions:[]};
    const approved=await approveSyntheticOfflineAccess(h,fixture);
    await h.internal(h.registry,'/__fixture_faults',{dropAckPath:'/internal/oauth/consume',dropAcks:1});
    const lost=await approved.complete();
    assert.equal(lost.status,503);
    const grants=async()=>((await h.get(admin+'/grants')).items as Record<string,unknown>[]);
    const [reserved]=await grants();
    assert.ok(reserved);
    const deadline=Number(reserved.authorizationReservationExpiresAt);
    assert.ok(Number.isSafeInteger(deadline)&&deadline>Date.now());
    assert.equal(reserved.authorizationCodeExpiresAt,undefined);
    const kv=await h.mf.getKVNamespace('OAUTH_KV');
    assert.deepEqual((await kv.list({prefix:'grant:'})).keys,[]);
    await h.internal(h.registry,'/__fixture_restart',{});
    await h.internal(h.registry,'/__fixture_faults',{now:deadline+1001});
    const alarm=await h.internal(h.registry,'/__fixture_alarm_if_due',{});
    assert.equal(alarm.fired,true);
    assert.ok(!(await grants()).some(row=>row.id===reserved.id));
    await h.internal(h.registry,'/__fixture_faults',{now:Date.now()});
    const session=await authorizeSyntheticOfflineAccess(h,fixture);
    assert.equal(typeof session.refreshToken,'string');
    assert.equal((await kv.list({prefix:'grant:'})).keys.length,1);
  }finally{await h.close();}
});

test('REM-R23 an invalid finite v2 Grant is denied and retained outside the active quota',async()=>{
  const h=await createCapacityHarness(0,{DEVELOPMENT_CONTRACT_V2_ENABLED:'true',DEVELOPMENT_CONTRACT_V2_EXECUTION_ENABLED:'true',
    REGISTRY_GRANT_BUDGET:'1'},{entryPoint:'tests/fixtures/optimization-fault-runtime.ts'});
  try{
    const connector=await h.request(admin+'/connectors',{expectedRevision:(await h.get(admin+'/state')).revision,label:'Lifetime fixture'});
    const fixture={agentId:String(connector.id),workspaceId:'',binding:{},lease:{},props:{},permissions:[]};
    const session=await authorizeSyntheticOfflineAccess(h,fixture);
    const grants=async()=>((await h.get(admin+'/grants')).items as Record<string,unknown>[]);
    const [original]=await grants();
    assert.ok(original);
    const expiresAt=Date.now()+60_000;
    await h.internal(h.registry,'/__fixture_finite_v2_grant',{grantId:original.id,expiresAt});
    const invoke=(token:string)=>h.mf.dispatchFetch(String(connector.endpoint),{
      method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json',
        Accept:'application/json, text/event-stream','MCP-Protocol-Version':'2025-11-25'},
      body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/list'}),
    });
    assert.equal((await invoke(session.accessToken)).status,403);
    const valid=await authorizeSyntheticOfflineAccess(h,fixture);
    assert.equal((await invoke(valid.accessToken)).status,200);
    await h.internal(h.registry,'/__fixture_faults',{now:expiresAt+1001});
    await h.internal(h.registry,'/__fixture_alarm',{});
    assert.equal((await grants()).find(row=>row.id===original.id)?.expiresAt,expiresAt);
  }finally{await h.close();}
});

test('REM-R25 mixed persisted consent retains lifetime and audience across rollout restarts and pause',async()=>{
  const directory=await mkdtemp(join(tmpdir(),'perch-mixed-oauth-'));
  const accessPolicy={OAUTH_ACCESS_TOKEN_TTL_SECONDS:'3600'};
  const enabled={...accessPolicy,DEVELOPMENT_CONTRACT_V2_ENABLED:'true',DEVELOPMENT_CONTRACT_V2_EXECUTION_ENABLED:'true'};
  try{
    const h=await createCapacityHarness(1,enabled,{persistDirectory:directory});
    try{
      const readConfig=()=>h.internal(h.registry,'/internal/config',{agentId:h.fixtures[0]!.agentId});
      assert.equal((await readConfig()).assignmentContractVersion,1);
      const legacyIssuanceStarted=Math.floor(Date.now()/1000);
      let legacy=await authorizeSyntheticOfflineAccess(h,h.fixtures[0]!);
      const legacyIssued=Math.floor(Date.now()/1000);
      assert.equal(legacy.expiresIn,900);
      const connector=await h.request(admin+'/connectors',{expectedRevision:(await h.get(admin+'/state')).revision,label:'Persistent consent'});
      let persistent=await authorizeSyntheticOfflineAccess(h,{agentId:String(connector.id),workspaceId:'',binding:{},lease:{},props:{},permissions:[]});
      assert.equal(persistent.expiresIn,3600);
      const consent=async(session:SyntheticOAuthSession)=>{
        const kv=await h.mf.getKVNamespace('OAUTH_KV');
        const matching=[];
        for(const entry of (await kv.list({prefix:'grant:'})).keys){
          const record=await kv.get(entry.name,'json') as {clientId:string;expiresAt?:number;resource:string}|null;
          if(record?.clientId===session.clientId)matching.push({expiration:entry.expiration,expiresAt:record.expiresAt,resource:record.resource});
        }
        assert.equal(matching.length,1);
        const client=(await kv.list({prefix:'client:'+session.clientId})).keys.find(row=>row.name==='client:'+session.clientId);
        assert.ok(client);
        const grants=(await h.get(admin+'/grants')).items as Record<string,unknown>[];
        const grant=grants.find(row=>row.clientId===session.clientId);
        assert.ok(grant);
        return {...matching[0]!,clientExpiration:client.expiration,registry:{id:grant.id,expiresAt:grant.expiresAt,state:grant.state}};
      };
      const originalLegacy=await consent(legacy),originalPersistent=await consent(persistent);
      assert.equal(originalLegacy.expiration,originalLegacy.expiresAt);
      assert.ok(Number(originalLegacy.expiresAt)>=legacyIssuanceStarted+30*86400&&Number(originalLegacy.expiresAt)<=legacyIssued+30*86400);
      assert.equal(originalLegacy.resource,legacy.resource);
      assert.equal(originalPersistent.resource,persistent.resource);
      assert.ok(Number.isSafeInteger(originalLegacy.clientExpiration));
      assert.equal(originalPersistent.expiration,undefined);
      assert.equal(originalPersistent.clientExpiration,undefined);
      assert.equal(originalPersistent.registry.expiresAt,null);
      const metadata=async()=>{
        const reply=await h.mf.dispatchFetch(base+'/.well-known/oauth-authorization-server');
        assert.equal(reply.status,200);
        const {issuer,token_endpoint,registration_endpoint}=await reply.json() as Record<string,unknown>;
        return {issuer,token_endpoint,registration_endpoint};
      };
      const identity=await metadata();
      assert.deepEqual(identity,{issuer:base,token_endpoint:base+'/token',registration_endpoint:base+'/register'});
      for (const bindings of [accessPolicy,enabled]){
        await h.restart(bindings);
        const config=await readConfig();
        assert.equal(config.issuer,base);
        assert.equal(config.assignmentContractVersion,2);
        assert.deepEqual(await metadata(),identity);
        const state=await h.get(admin+'/state');
        await h.request(admin+'/pause',{expectedRevision:state.policyRevision,paused:true});
        legacy=await refreshSyntheticSession(h,legacy);
        persistent=await refreshSyntheticSession(h,persistent);
        assert.equal(legacy.expiresIn,900);
        assert.equal(persistent.expiresIn,3600);
        assert.deepEqual(await consent(legacy),originalLegacy);
        assert.deepEqual(await consent(persistent),originalPersistent);
        const wrong=await h.mf.dispatchFetch(base+'/token',{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},
          body:new URLSearchParams({grant_type:'refresh_token',client_id:persistent.clientId,refresh_token:persistent.refreshToken,resource:legacy.resource})});
        assert.equal(wrong.status,400);
        assert.equal((await wrong.json() as {error:string}).error,'invalid_target');
        const paused=await h.get(admin+'/state');
        await h.request(admin+'/pause',{expectedRevision:paused.policyRevision,paused:false});
        const catalog=await h.mf.dispatchFetch(persistent.resource,{method:'POST',headers:{Authorization:'Bearer '+persistent.accessToken,
          'Content-Type':'application/json',Accept:'application/json, text/event-stream','MCP-Protocol-Version':'2025-11-25'},
          body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/list'})});
        assert.equal(catalog.status,bindings===enabled?200:409);
        if(bindings!==enabled)assert.equal((await catalog.json() as {code:string}).code,'UPGRADE_REQUIRED');
      }
    }finally{await h.close();}
  }finally{await rm(directory,{force:true,recursive:true});}
});

for (const ttl of [900,1800,3600,7200,86400,604800,2592000,31536000,24*86400,315360000]) {
  test('F16 actual SDK persistent v2 consent, KV expiry and revocation: '+ttl+' seconds', {timeout:30_000}, async()=>{
    const h=await createCapacityHarness(0,{DEVELOPMENT_CONTRACT_V2_ENABLED:'true',DEVELOPMENT_CONTRACT_V2_EXECUTION_ENABLED:'true',
      OAUTH_ACCESS_TOKEN_TTL_SECONDS:String(ttl),REGISTRY_GRANT_BUDGET:'1'},{entryPoint:'tests/fixtures/oauth-refresh-runtime.ts'});
    try {
      const connector=await h.request(admin+'/connectors',{expectedRevision:(await h.get(admin+'/state')).revision,label:'Persistent Connector'});
      const fixture={agentId:String(connector.id),workspaceId:'',binding:{},lease:{},props:{},permissions:[]};
      const start=Math.floor(Date.now()/1000);
      let session=await authorizeSyntheticOfflineAccess(h,fixture);
      await settleSyntheticOAuthTasks(h);
      assert.equal(session.expiresIn,ttl);
      const oauth=await h.mf.getKVNamespace('OAUTH_KV');
      const clients=(await oauth.list({prefix:'client:'})).keys;
      const sdkGrants=(await oauth.list({prefix:'grant:'})).keys;
      const tokens=(await oauth.list({prefix:'token:'})).keys;
      assert.equal(clients.length,1);
      assert.equal(sdkGrants.length,1);
      assert.equal(tokens.length,1);
      assert.equal(clients[0]!.expiration,undefined);
      assert.equal(sdkGrants[0]!.expiration,undefined);
      assert.ok(Number(tokens[0]!.expiration)>=start+ttl && Number(tokens[0]!.expiration)<=Math.floor(Date.now()/1000)+ttl+1);
      const grants=(await h.get(admin+'/grants')).items as Record<string,unknown>[];
      const grant=grants[0]!;
      assert.equal(grant.expiresAt,null);
      assert.equal(grant.state,'active');
      const invoke=(token:string)=>h.mf.dispatchFetch(String(connector.endpoint),{
        method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json',Accept:'application/json, text/event-stream','MCP-Protocol-Version':'2025-11-25'},
        body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/list'})});
      assert.equal((await invoke(session.accessToken)).status,200);
      const suspended=await h.update(admin+'/connectors/'+connector.id,{expectedRevision:connector.revision,suspended:true});
      session=await refreshSyntheticSession(h,session);
      assert.equal(session.expiresIn,ttl);
      assert.equal((await invoke(session.accessToken)).status,403);
      await h.update(admin+'/connectors/'+connector.id,{expectedRevision:suspended.revision,suspended:false});
      assert.equal((await invoke(session.accessToken)).status,200);
      await h.request(admin+'/grants/'+grant.id+'/revoke',{expectedRevision:grant.revision});
      assert.equal((await invoke(session.accessToken)).status,403);
      const denied=await h.mf.dispatchFetch(base+'/token',{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},
        body:new URLSearchParams({grant_type:'refresh_token',client_id:session.clientId,refresh_token:session.refreshToken,resource:session.resource})});
      assert.equal(denied.status,400);
      assert.equal((await denied.json() as {error:string}).error,'invalid_grant');
      const next=await authorizeSyntheticOfflineAccess(h,fixture);
      assert.equal((await invoke(next.accessToken)).status,200);
    }finally{await h.close();}
  });
}
