import {createHash,createHmac} from 'node:crypto';
import {ApiError,canonical} from './common.js';

export const OAUTH_APPROVAL_ADMISSION_KEY='oauth-approval-admission/v1';
export const OAUTH_APPROVAL_WINDOW_MS=60_000;
export const OAUTH_APPROVAL_ORIGINS=['same','perchance','chatgpt','other','direct'] as const;
type OriginClass=typeof OAUTH_APPROVAL_ORIGINS[number];

interface ApprovalWindow {
  expiresAt:number;
  total:number;
  clients:Record<string,number>;
  origins:Partial<Record<OriginClass,number>>;
}
export interface OAuthApprovalAdmissionState {
  handleKey:string;
  window?:ApprovalWindow;
  pending:Record<string,{id:string;expiresAt:number}>;
}

export function approvalHandle(key:string,id:string,intent:string):string {
  return createHmac('sha256',key).update(canonical(['oauth-approval-handle-v1',id,intent])).digest('base64url');
}

export function reserveOAuthApproval(state:OAuthApprovalAdmissionState,clientId:string,origin:unknown,now:number):void {
  const originClass=OAUTH_APPROVAL_ORIGINS.find(category=>category===origin)??'direct';
  const window=state.window&&state.window.expiresAt>now?state.window:{
    expiresAt:now+OAUTH_APPROVAL_WINDOW_MS,total:0,clients:{},origins:{},
  };
  const client=createHash('sha256').update(clientId).digest('hex');
  const clientCount=window.clients[client]??0,originCount=window.origins[originClass]??0;
  if(clientCount>=12||originCount>=60||window.total>=120){
    const retryAfter=Math.max(1,Math.min(60,Math.ceil((window.expiresAt-now)/1000)));
    throw new ApiError('QUOTA_EXCEEDED','OAuth authorization allocation limit reached.',429,
      'Wait for Retry-After before starting a new authorization.',undefined,false,retryAfter);
  }
  window.total++;
  window.clients[client]=clientCount+1;
  window.origins[originClass]=originCount+1;
  state.window=window;
}
