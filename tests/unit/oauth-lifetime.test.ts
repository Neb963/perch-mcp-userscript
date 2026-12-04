import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_ACCESS_TOKEN_TTL_SECONDS, GRANT_REVOCATION_RETENTION_MS, MAX_ACCESS_TOKEN_TTL_SECONDS, MAX_SINGLE_TIMER_MS,
  grantLifecycleState, grantCleanupDue, grantDueDates, grantEpochStatus, grantQuotaProjection, persistentAccessTokenTTL } from '../../apps/gateway/src/oauth-lifetime.js';

test('REM-R23 finite v2 Grant lifetimes fail closed and remain available for inspection',()=>{
  const now=1795000000000;
  const malformed={contractVersion:2,state:'active',expiresAt:now+60_000};
  assert.equal(grantLifecycleState(malformed,now),undefined);
  assert.equal(grantCleanupDue(malformed,now+90_000),false);
  assert.equal(grantLifecycleState({...malformed,expiresAt:null},now),'active');
  const legacy={state:'active',expiresAt:now+60_000};
  assert.equal(grantLifecycleState(legacy,now),'active');
  assert.equal(grantCleanupDue(legacy,now+90_000),true);
});
test('F16 persistent Grants have no age-based expiry or cleanup; old finite and revoked records fail closed', () => {
  const now = 10 * 365 * 86400000;
  const persistent = {contractVersion:2,state:'active',expiresAt:null};
  assert.equal(grantLifecycleState(persistent,now),'active');
  assert.equal(grantCleanupDue(persistent,now),false);
  assert.equal(grantLifecycleState({state:'active',expiresAt:null},now),undefined);
  assert.equal(grantLifecycleState({...persistent,expiresAt:now-1},now),undefined);
  assert.equal(grantLifecycleState({...persistent,state:'revoked'},now),undefined);
  assert.equal(grantLifecycleState(undefined,now),undefined);
  const revoked={...persistent,state:'revoked',revokedAt:now};
  assert.equal(grantCleanupDue(revoked,now+86400000),false);
  assert.equal(grantCleanupDue(revoked,now+8*86400000),true);
});
test('REM-R23 quota separates provisional codes, in-flight exchange reservations and sealed consent',()=>{
  const now=1795000000000;
  const v2={contractVersion:2,state:'active',expiresAt:null,credentialEpoch:3,authorizationReservationExpiresAt:now+60000};
  assert.deepEqual(grantQuotaProjection(v2),{state:'provisional',expiresAt:now+60000,credentialEpoch:3});
  assert.equal(grantLifecycleState(v2,now),'provisional');
  assert.equal(grantLifecycleState(v2,now+60000),undefined);
  const undated={...v2,authorizationCodeExchangeStarted:false,authorizationReservationExpiresAt:undefined};
  assert.equal(grantLifecycleState(undated,now),undefined);
  assert.equal(grantQuotaProjection(undated),undefined);
  assert.deepEqual(grantQuotaProjection({...v2,authorizationCodeExpiresAt:now+1000}),
    {state:'provisional',expiresAt:now+1000,credentialEpoch:3});
  const exchanging={...v2,authorizationCodeExchangeStarted:true,sdkGrantId:'fixture'};
  assert.deepEqual(grantQuotaProjection(exchanging),{state:'exchanging',expiresAt:null,credentialEpoch:3});
  assert.equal(grantLifecycleState(exchanging,now),'exchanging');
  assert.equal(grantLifecycleState({...exchanging,sdkGrantId:undefined},now),'exchanging');
  assert.deepEqual(grantQuotaProjection({...exchanging,sdkTokenGeneration:'invalid'}),grantQuotaProjection(exchanging));
  assert.deepEqual(grantQuotaProjection({...exchanging,sdkTokenGeneration:'v2:'+'a'.repeat(64)}),
    {state:'active',expiresAt:null,credentialEpoch:3});
  assert.equal(grantLifecycleState({...exchanging,sdkTokenGeneration:'v2:'+'a'.repeat(64)},now),'active');
  assert.equal(grantQuotaProjection({...v2,state:'revoked'}),undefined);
  assert.equal(grantQuotaProjection({...v2,expiresAt:now+60000}),undefined);
  assert.deepEqual(grantQuotaProjection({state:'active',expiresAt:now+60000}),
    {state:'active',expiresAt:now+60000,credentialEpoch:null});
});
test('F16 finite access lifetime candidates are explicit and bounded', () => {
  for(const seconds of [900,1800,3600,7200,86400,604800,2592000,31536000,24*86400,315360000])
    assert.equal(persistentAccessTokenTTL(String(seconds)),seconds);
  assert.equal(persistentAccessTokenTTL(undefined),24 * 86400);
  assert.equal(DEFAULT_ACCESS_TOKEN_TTL_SECONDS * 1000 <= MAX_SINGLE_TIMER_MS,true);
  assert.equal((DEFAULT_ACCESS_TOKEN_TTL_SECONDS + 86400) * 1000 > MAX_SINGLE_TIMER_MS,true);
  assert.equal(MAX_ACCESS_TOKEN_TTL_SECONDS,315360000);
  assert.equal(persistentAccessTokenTTL(String(MAX_ACCESS_TOKEN_TTL_SECONDS)),MAX_ACCESS_TOKEN_TTL_SECONDS);
  for(const raw of ['0','-1','Infinity','NaN','1.5','315360001',' 900'])
    assert.throws(()=>persistentAccessTokenTTL(raw));
});
test('REM-R23 Grant lifecycle deadlines keep pending authority, retention and SDK repair separate',()=>{
  const now=1795000000000;
  const v2={contractVersion:2,state:'active',expiresAt:null,credentialEpoch:2};
  const provisional={...v2,authorizationReservationExpiresAt:now,authorizationCodeExpiresAt:now+1000};
  assert.deepEqual(grantDueDates(provisional),[['reservation',now]]);
  assert.equal(grantCleanupDue(provisional,now),true);
  assert.equal(grantEpochStatus(provisional,3),'SUPERSEDED');
  assert.equal(grantEpochStatus(provisional,1),'UNVERIFIED');
  assert.equal(grantEpochStatus(provisional,2),undefined);
  assert.deepEqual(grantDueDates({...v2,expiresAt:now}),[]);
  const historical={state:'active',expiresAt:now,authorizationCodeExchangeStarted:true};
  assert.deepEqual(grantDueDates(historical),[['consent',now]]);
  const ambiguous={...historical,authorizationReservationExpiresAt:now-1000,sdkGrantId:'fixture',sdkReconcileAt:now+1000};
  assert.deepEqual(grantDueDates(ambiguous),[['sdk',now+1000]]);
  assert.equal(grantCleanupDue(ambiguous,now+2000),false);
  assert.deepEqual(grantDueDates({...ambiguous,sdkTokenGeneration:'v2:'+'a'.repeat(64)}),[['consent',now]]);
  const revoked={...v2,state:'revoked',revokedAt:now};
  assert.deepEqual(grantDueDates(revoked),[['revoked-retention',now+GRANT_REVOCATION_RETENTION_MS]]);
  assert.deepEqual(grantDueDates({...revoked,revocationCause:'CREDENTIAL_RECOVERY'}),[]);
  assert.deepEqual(grantDueDates({...revoked,sdkCleanupPending:true,sdkGrantId:'fixture',sdkReconcileAt:now+5000}),[['sdk',now+5000]]);
});
