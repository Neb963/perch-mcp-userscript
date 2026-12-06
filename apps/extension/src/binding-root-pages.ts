import {BrowserError,base64ToBytes,bytesToBase64,digest} from './native-types.js';

/** Only existing Binding root pointers may use this fixed protocol. The
 * ordinary storage-value and message limits remain unchanged. */
export const bindingRootPageBytes=192*1024;
export const bindingRootMaxBytes=16*1024*1024;
const hash=/^[a-f0-9]{64}$/;
export function isBindingRootKey(key:string):boolean{
  return /^perch:binding-v2:[A-Za-z0-9_-]{1,128}:[A-Za-z0-9_-]{1,128}:(0|[1-9]\d{0,15}):(0|[1-9]\d{0,15}):[a-f0-9]{64}:epoch:[1-9]\d{0,15}:root:(?:local|checkpoint:[a-f0-9-]{36})$/.test(key);
}
export interface BindingRootPageRequest {offset:number;rootDigest?:string;scopeDigest?:string}
export interface BindingRootPage {offset:number;totalBytes:number;rootDigest:string;scopeDigest:string;data:string}
export function validBindingRootPageRequest(value:unknown):value is BindingRootPageRequest{
  if(!value||typeof value!=='object'||Array.isArray(value))return false;
  const row=value as Record<string,unknown>;
  if(typeof row.offset!=='number'||!Number.isSafeInteger(row.offset)||row.offset<0||
    row.offset>=bindingRootMaxBytes||row.offset%bindingRootPageBytes!==0)return false;
  if(row.offset===0)return Object.keys(row).join(',')==='offset';
  return Object.keys(row).sort().join(',')==='offset,rootDigest,scopeDigest'&&
    typeof row.rootDigest==='string'&&hash.test(row.rootDigest)&&typeof row.scopeDigest==='string'&&hash.test(row.scopeDigest);
}
export async function bindingRootPage(bytes:Uint8Array,scopeDigest:string,request:BindingRootPageRequest):Promise<BindingRootPage>{
  if(!bytes.length||bytes.length>bindingRootMaxBytes)throw new BrowserError('STORAGE_CORRUPT','Retained root metadata exceeds its bound.');
  const rootDigest=await digest(bytes);
  if(request.offset>=bytes.length||request.rootDigest!==undefined&&request.rootDigest!==rootDigest||
    request.scopeDigest!==undefined&&request.scopeDigest!==scopeDigest)
    throw new BrowserError('STALE_REVISION','The original root or storage authority changed during pagination.');
  return {offset:request.offset,totalBytes:bytes.length,rootDigest,scopeDigest,
    data:bytesToBase64(bytes.subarray(request.offset,request.offset+bindingRootPageBytes))};
}
export function decodeBindingRootPage(value:unknown,request:BindingRootPageRequest,expectedTotal?:number){
  const corrupt=()=>new BrowserError('STORAGE_CORRUPT','The Binding root page acknowledgement is invalid.');
  const row=value as Partial<BindingRootPage>|null;
  if(!row||row.offset!==request.offset||typeof row.totalBytes!=='number'||!Number.isSafeInteger(row.totalBytes)||
    row.totalBytes<=row.offset||row.totalBytes>bindingRootMaxBytes||
    expectedTotal!==undefined&&row.totalBytes!==expectedTotal||
    typeof row.rootDigest!=='string'||!hash.test(row.rootDigest)||
    typeof row.scopeDigest!=='string'||!hash.test(row.scopeDigest)||
    request.rootDigest!==undefined&&request.rootDigest!==row.rootDigest||
    request.scopeDigest!==undefined&&request.scopeDigest!==row.scopeDigest||
    typeof row.data!=='string')throw corrupt();
  const length=Math.min(bindingRootPageBytes,row.totalBytes-row.offset);
  if(row.data.length!==4*Math.ceil(length/3))throw corrupt();
  let bytes:Uint8Array;
  try{bytes=base64ToBytes(row.data);}catch{throw corrupt();}
  if(bytes.length!==length||bytesToBase64(bytes)!==row.data)throw corrupt();
  return {bytes,totalBytes:row.totalBytes,rootDigest:row.rootDigest,scopeDigest:row.scopeDigest};
}
