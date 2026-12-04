import { ApiError } from './common.js';
import { versionedOperationDigest } from '../../../packages/contracts/src/canonical-operation.js';

/** Bounded finite access-token candidates; persistent consent is independent. */
export const MAX_ACCESS_TOKEN_TTL_SECONDS = 10 * 365 * 86400;
/** Single browser timers overflow above 2^31-1 ms; reserve an additional
 * scheduling margin. This bounds the default, not revocable consent. */
export const DEFAULT_ACCESS_TOKEN_TTL_SECONDS = 24 * 86400;
export const MAX_SINGLE_TIMER_MS = 2_147_483_647;
export const AUTHORIZATION_CODE_TTL_MS = 60_000;
export const LEGACY_ACCESS_TOKEN_TTL_SECONDS = 900;
export const LEGACY_CONSENT_TTL_SECONDS = 30 * 86400;
export const MAX_PENDING_AUTHORIZATION_CODES=100;
export const GRANT_REVOCATION_RETENTION_MS=7*86_400_000;
export function persistentAccessTokenTTL(raw: string | undefined): number {
  // The pinned SDK accepted ten-year tokens, but Chromium clamps timers beyond
  // 2^31-1 milliseconds to near-zero. A client that schedules its refresh by
  // expires_in * 1000 can loop and exhaust OAuth KV. Use the longest whole-day
  // timer-safe default (24 days); keep explicit longer TTLs an opt-in awaiting
  // OWNER-02 real-client evidence. Permanent refresh consent is independent.
  if (raw === undefined) return DEFAULT_ACCESS_TOKEN_TTL_SECONDS;
  if (!/^[1-9][0-9]{0,9}$/.test(raw)) throw new ApiError('INVALID_INPUT', 'Invalid access token lifetime.');
  const ttl = Number(raw);
  if (!Number.isSafeInteger(ttl) || ttl < 60 || ttl > MAX_ACCESS_TOKEN_TTL_SECONDS)
    throw new ApiError('INVALID_INPUT', 'Access token lifetime is outside the supported candidate range.');
  return ttl;
}

type GrantLifetime = { contractVersion?: number; state: string; expiresAt: number | null; revokedAt?: number;
  authorizationCodeExpiresAt?:number; authorizationReservationExpiresAt?:number; authorizationCodeExchangeStarted?:boolean;
  sdkCleanupPending?:true; revocationCause?:unknown; credentialEpochQuarantined?:true;
  sdkGrantId?:unknown;sdkTokenGeneration?:unknown;sdkReconcileAt?:number };
export function grantRetainedAfterRecovery(grant:{revocationCause?:unknown}):boolean {
  return grant.revocationCause==='CREDENTIAL_RECOVERY'||grant.revocationCause==='SUPERSEDED_CREDENTIAL_EPOCH';
}
export function grantEpochStatus(grant:{credentialEpochQuarantined?:unknown;credentialEpoch?:unknown;contractVersion?:unknown},
  currentEpoch:number):'SUPERSEDED'|'UNVERIFIED'|undefined {
  if(grant.credentialEpochQuarantined===true)return 'UNVERIFIED';
  const epoch=grant.credentialEpoch;
  if(epoch===undefined&&grant.contractVersion===undefined)return undefined;
  if(typeof epoch!=='number'||!Number.isSafeInteger(epoch)||epoch<1||epoch>currentEpoch)return 'UNVERIFIED';
  return epoch<currentEpoch?'SUPERSEDED':undefined;
}
export function grantLifetimeValid(grant:{contractVersion?:unknown;expiresAt?:unknown}):boolean {
  if(grant.contractVersion===2)return grant.expiresAt===null;
  return grant.contractVersion===undefined&&typeof grant.expiresAt==='number'&&
    Number.isSafeInteger(grant.expiresAt)&&grant.expiresAt>0;
}
export function grantReservationDeadline(grant:{authorizationCodeExchangeStarted?:unknown;
  authorizationReservationExpiresAt?:unknown;authorizationCodeExpiresAt?:unknown}):number|undefined {
  if(grant.authorizationCodeExchangeStarted===true)return undefined;
  let deadline:number|undefined;
  for(const stamp of [grant.authorizationReservationExpiresAt,grant.authorizationCodeExpiresAt]){
    if(stamp===undefined)continue;
    if(typeof stamp!=='number'||!Number.isSafeInteger(stamp)||stamp<=0)return 0;
    deadline=deadline===undefined?stamp:Math.min(deadline,stamp);
  }
  return deadline;
}

type GrantPhase='provisional'|'exchanging'|'active';
type GrantLifecycleFields={state?:unknown;contractVersion?:unknown;expiresAt?:unknown;credentialEpochQuarantined?:unknown;
  authorizationCodeExchangeStarted?:unknown;authorizationReservationExpiresAt?:unknown;authorizationCodeExpiresAt?:unknown;
  sdkGrantId?:unknown;sdkTokenGeneration?:unknown};

function grantLifecycle(grant:GrantLifecycleFields):{state:GrantPhase;expiresAt:number|null}|undefined {
  if(grant.state!=='active'||grant.credentialEpochQuarantined===true||!grantLifetimeValid(grant))return undefined;
  const expiresAt=grant.expiresAt as number|null;
  const reservation=grantReservationDeadline(grant);
  if(reservation!==undefined){
    if(reservation<=0)return undefined;
    return {state:'provisional',expiresAt:Math.min(reservation,expiresAt??Infinity)};
  }
  // An explicit pre-exchange record without a deadline cannot stand in for
  // a pre-hook Grant whose credentials were issued by the compatible SDK.
  if(grant.authorizationCodeExchangeStarted===false)return undefined;
  if(grant.sdkGrantId!==undefined){
    return {state:grantSdkSealValid(grant)?'active':'exchanging',expiresAt};
  }
  // A pre-hook exchanged Grant remains valid. The newer reservation marker
  // denotes a record whose missing seal must not be interpreted as consent.
  return {state:grant.authorizationReservationExpiresAt===undefined&&grant.sdkTokenGeneration===undefined?'active':'exchanging',expiresAt};
}

export function grantQuotaProjection(grant:Record<string,unknown>):
    {state:GrantPhase;expiresAt:number|null;credentialEpoch:number|null}|undefined {
  const lifecycle=grantLifecycle(grant);
  if(!lifecycle)return undefined;
  let credentialEpoch:number|null=null;
  if(grant.contractVersion===2||grant.credentialEpoch!==undefined){
    if(typeof grant.credentialEpoch!=='number'||!Number.isSafeInteger(grant.credentialEpoch)||grant.credentialEpoch<1)return undefined;
    credentialEpoch=grant.credentialEpoch;
  }
  return {...lifecycle,credentialEpoch};
}

export function grantSdkSealValid(grant:{sdkGrantId?:unknown;sdkTokenGeneration?:unknown}):boolean {
  return typeof grant.sdkGrantId==='string'&&/^[A-Za-z0-9_-]{1,128}$/.test(grant.sdkGrantId)&&
    typeof grant.sdkTokenGeneration==='string'&&versionedOperationDigest.test(grant.sdkTokenGeneration);
}
export function grantLifecycleState(grant: GrantLifecycleFields | null | undefined, now = Date.now()):GrantPhase|undefined {
  const lifecycle=grant&&grantLifecycle(grant);
  if(lifecycle&&(lifecycle.expiresAt===null||lifecycle.expiresAt>now))return lifecycle.state;
}
export type GrantDueDimension='reservation'|'consent'|'revoked-retention'|'sdk';
export function grantDueDates(grant:GrantLifetime|Record<string,unknown>):Array<[GrantDueDimension,number]> {
  const dates:Array<[GrantDueDimension,number]>=[];
  if(!grantLifetimeValid(grant))return dates;
  const unresolved=grant.state==='active'&&grant.authorizationCodeExchangeStarted===true&&
    (grant.authorizationReservationExpiresAt!==undefined||grant.sdkGrantId!==undefined)&&!grantSdkSealValid(grant);
  const sdkPending=grant.state==='revoked'?grant.sdkCleanupPending===true:unresolved&&grant.credentialEpochQuarantined!==true;
  if(sdkPending&&typeof grant.sdkGrantId==='string'&&typeof grant.sdkReconcileAt==='number'&&
    Number.isSafeInteger(grant.sdkReconcileAt)&&grant.sdkReconcileAt>0)
    dates.push(['sdk',grant.sdkReconcileAt]);
  if(grant.sdkCleanupPending||grantRetainedAfterRecovery(grant)||grant.credentialEpochQuarantined===true)return dates;
  if(grant.state==='revoked'&&typeof grant.revokedAt==='number'&&grant.revokedAt>0&&
    Number.isSafeInteger(grant.revokedAt)&&Number.isSafeInteger(grant.revokedAt+GRANT_REVOCATION_RETENTION_MS))
    dates.push(['revoked-retention',grant.revokedAt+GRANT_REVOCATION_RETENTION_MS]);
  if(grant.state!=='active')return dates;
  const reservation=grantReservationDeadline(grant);
  if(reservation!==undefined){
    if(reservation>0)dates.push(['reservation',Math.min(reservation,typeof grant.expiresAt==='number'?grant.expiresAt:Infinity)]);
  }else if(!unresolved&&typeof grant.expiresAt==='number')dates.push(['consent',grant.expiresAt]);
  return dates;
}
export function grantCleanupDue(grant:GrantLifetime,now:number):boolean {
  return grantDueDates(grant).some(([kind,due])=>kind==='reservation'?due<=now:kind!=='sdk'&&due<now);
}
