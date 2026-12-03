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
  sdkCleanupPending?:true; revocationCause?:unknown; credentialEpochQuarantined?:true };
export function grantRetainedAfterRecovery(grant:{revocationCause?:unknown}):boolean {
  return grant.revocationCause==='CREDENTIAL_RECOVERY'||grant.revocationCause==='SUPERSEDED_CREDENTIAL_EPOCH';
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

export function grantQuotaProjection(grant:Record<string,unknown>):
    {state:'provisional'|'exchanging'|'active';expiresAt:number|null;credentialEpoch:number|null}|undefined {
  if(grant.state!=='active'||grant.credentialEpochQuarantined===true||!grantLifetimeValid(grant))return undefined;
  const expiresAt=grant.expiresAt as number|null;
  let credentialEpoch:number|null=null;
  if(grant.contractVersion===2||grant.credentialEpoch!==undefined){
    if(typeof grant.credentialEpoch!=='number'||!Number.isSafeInteger(grant.credentialEpoch)||grant.credentialEpoch<1)return undefined;
    credentialEpoch=grant.credentialEpoch;
  }
  const reservation=grantReservationDeadline(grant);
  if(reservation!==undefined){
    if(reservation<=0)return undefined;
    return {state:'provisional',expiresAt:Math.min(reservation,expiresAt??Infinity),credentialEpoch};
  }
  if(grant.sdkGrantId!==undefined){
    return {state:grantSdkSealValid(grant)?'active':'exchanging',expiresAt,credentialEpoch};
  }
  // A pre-hook exchanged Grant remains valid. The newer reservation marker
  // denotes a record whose missing seal must not be interpreted as consent.
  return {state:grant.authorizationReservationExpiresAt===undefined?'active':'exchanging',expiresAt,credentialEpoch};
}

export function grantSdkSealValid(grant:{sdkGrantId?:unknown;sdkTokenGeneration?:unknown}):boolean {
  return typeof grant.sdkGrantId==='string'&&/^[A-Za-z0-9_-]{1,128}$/.test(grant.sdkGrantId)&&
    typeof grant.sdkTokenGeneration==='string'&&versionedOperationDigest.test(grant.sdkTokenGeneration);
}
export function grantIsActive(grant: GrantLifetime | null | undefined, now = Date.now()): boolean {
  if (!grant || grant.state !== 'active' || grant.credentialEpochQuarantined===true || !grantLifetimeValid(grant)) return false;
  const reservation=grantReservationDeadline(grant);
  if(reservation!==undefined&&reservation<=now)return false;
  return grant.expiresAt===null||grant.expiresAt>now;
}
export function grantCleanupDue(grant: GrantLifetime, now: number): boolean {
  if(!grantLifetimeValid(grant)||grant.sdkCleanupPending||grantRetainedAfterRecovery(grant)||grant.credentialEpochQuarantined===true)return false;
  if (grant.state === 'revoked' && Number.isSafeInteger(grant.revokedAt))
    return grant.revokedAt! + 7 * 86400000 < now;
  const reservation=grantReservationDeadline(grant);
  return (reservation!==undefined&&reservation>0&&reservation<=now)||
    typeof grant.expiresAt === 'number' && Number.isSafeInteger(grant.expiresAt) && grant.expiresAt < now;
}
