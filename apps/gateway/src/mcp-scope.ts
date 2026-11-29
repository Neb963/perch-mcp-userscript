import {parseDevelopmentCall} from '../../../packages/contracts/src/development-v2.js';
import {MAX_BODY,parseBody} from './common.js';

/** A validated v2 tools/call performs fresh Registry authorization inside
 * mcpDevelopment. Every other message retains the outer generic Grant check.
 * This is only request classification; never a cached or delegated authority. */
export async function inspectDevelopmentCall(request:Request):Promise<{scoped:boolean;method:string|null}> {
  if(request.method!=='POST') return {scoped:false,method:null};
  if(!request.headers.get('content-type')?.toLowerCase().startsWith('application/json'))return {scoped:false,method:null};
  let method:string|null=null;
  try {
    const body=await parseBody(request.clone(),MAX_BODY);
    if(body.jsonrpc==='2.0'&&typeof body.method==='string')method=body.method;
    if(method!=='tools/call')return {scoped:false,method};
    const params=body.params;
    if(!params||typeof params!=='object'||Array.isArray(params))return {scoped:false,method};
    const values=params as Record<string,unknown>;
    if(typeof values.name!=='string')return {scoped:false,method};
    parseDevelopmentCall(values.name,values.arguments??{});
    return {scoped:true,method};
  }catch{return {scoped:false,method};}
}
export async function isScopedDevelopmentCall(request:Request):Promise<boolean>{return (await inspectDevelopmentCall(request)).scoped;}
