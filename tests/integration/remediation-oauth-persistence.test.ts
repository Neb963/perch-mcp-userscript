import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { approveSyntheticOfflineAccess, authorizeSyntheticOfflineAccess, refreshSyntheticSession, settleSyntheticOAuthTasks, type SyntheticOAuthSession } from '../fixtures/oauth-refresh-client.js';
import { createCapacityHarness } from './gateway-capacity-harness.js';
const admin='/api/v1/admin';
const base='https://capacity.test';

async function lifecycleFixture(bindings:Record<string,string>={}){
  const h=await createCapacityHarness(0,{DEVELOPMENT_CONTRACT_V2_ENABLED:'true',DEVELOPMENT_CONTRACT_V2_EXECUTION_ENABLED:'true',...bindings},
    {entryPoint:'tests/fixtures/optimization-fault-runtime.ts'});
  try{
    const connector=await h.request(admin+'/connectors',{expectedRevision:(await h.get(admin+'/state')).revision,label:'SDK lifecycle fixture'});
    return {h,fixture:{agentId:String(connector.id),workspaceId:'',binding:{},lease:{},props:{},permissions:[]},
      grants:async()=>((await h.get(admin+'/grants')).items as Record<string,unknown>[]),
      token:(parameters:Record<string,string>)=>h.mf.dispatchFetch(base+'/token',{method:'POST',
        headers:{'Content-Type':'application/x-www-form-urlencoded'},body:new URLSearchParams(parameters)})};
  }catch(error){await h.close();throw error;}
}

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
    const results=await Promise.all(parameters.map(token));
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
      for(let index=0;index<100;index++){
        const approval=await approveSyntheticOfflineAccess(h,fixture,first?.client_id);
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
