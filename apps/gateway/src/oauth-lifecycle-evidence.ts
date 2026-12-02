import type { Env } from './common.js';

const tokenId = /^[a-f0-9]{64}$/;
type Identity = {id:string; sdkGrantId:string; clientId:string};
const grantKey = (id:Identity) => 'grant:operator:'+id.sdkGrantId;
const tokenPrefix = (id:Identity) => 'token:operator:'+id.sdkGrantId+':';

/** A completed initial exchange requires positive evidence in both SDK
 * records. An absent, partial or eventually inconsistent read is inconclusive. */
export async function inspectSdkExchange(env:Env,identity:Identity,now:number):Promise<string|undefined> {
  const grant=await env.OAUTH_KV.get<{id?:unknown;userId?:unknown;clientId?:unknown;
    metadata?:{grantId?:unknown};authCodeWrappedKey?:unknown}>(grantKey(identity),'json');
  if(!grant||grant.id!==identity.sdkGrantId||grant.userId!=='operator'||grant.clientId!==identity.clientId||
     grant.metadata?.grantId!==identity.id||grant.authCodeWrappedKey!==undefined)return undefined;
  const prefix=tokenPrefix(identity);
  const page=await env.OAUTH_KV.list({prefix,limit:8});
  for(const entry of page.keys){
    const generation=entry.name.slice(prefix.length);
    if(!entry.name.startsWith(prefix)||!tokenId.test(generation))continue;
    const token=await env.OAUTH_KV.get<{id?:unknown;grantId?:unknown;userId?:unknown;expiresAt?:unknown;
      grant?:{clientId?:unknown}}>(entry.name,'json');
    if(token?.id===generation&&token.grantId===identity.sdkGrantId&&token.userId==='operator'&&
       token.grant?.clientId===identity.clientId&&typeof token.expiresAt==='number'&&
       Number.isSafeInteger(token.expiresAt)&&token.expiresAt>Math.floor(now/1000))return generation;
  }
  return undefined;
}

/** Already-revoked identities can only lose credential records. Return a
 * complete traversal once the exact key range and parent delete succeed. */
export async function removeRevokedSdkRecords(env:Env,identity:Identity):Promise<{complete:boolean;removed:number}> {
  const prefix=tokenPrefix(identity);
  const page=await env.OAUTH_KV.list({prefix,limit:16});
  for(const entry of page.keys){
    if(!entry.name.startsWith(prefix)||!tokenId.test(entry.name.slice(prefix.length)))return {complete:false,removed:0};
    await env.OAUTH_KV.delete(entry.name);
  }
  if(!page.list_complete)return {complete:false,removed:page.keys.length};
  await env.OAUTH_KV.delete(grantKey(identity));
  return {complete:true,removed:page.keys.length};
}
