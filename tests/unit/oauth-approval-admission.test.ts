import assert from 'node:assert/strict';
import {test} from 'node:test';
import {ApiError,errorResponse} from '../../apps/gateway/src/common.js';
import {approvalHandle,OAUTH_APPROVAL_WINDOW_MS,reserveOAuthApproval,type OAuthApprovalAdmissionState}
  from '../../apps/gateway/src/oauth-approval-admission.js';

test('REM-R29 approval admission retains bounded client and origin counts through a fixed TTL',()=>{
  const now=1_795_000_000_000;
  const state:OAuthApprovalAdmissionState={handleKey:'unit-fixture',pending:{}};
  const denied=(fn:()=>void,remaining:number)=>assert.throws(fn,(error:unknown)=>
    error instanceof ApiError&&error.code==='QUOTA_EXCEEDED'&&error.status===429&&
    errorResponse(error).headers.get('Retry-After')===String(remaining));
  for(let i=0;i<12;i++)reserveOAuthApproval(state,'first','same',now);
  denied(()=>reserveOAuthApproval(state,'first','chatgpt',now+1),60);
  for(let i=0;i<48;i++)reserveOAuthApproval(state,'same-'+i,'same',now+1000);
  denied(()=>reserveOAuthApproval(state,'extra','same',now+3000),57);
  for(let i=0;i<60;i++)reserveOAuthApproval(state,'other-'+i,'other',now+1000);
  denied(()=>reserveOAuthApproval(state,'extra','chatgpt',now-2000),60);
  assert.equal(Object.keys(state.window!.clients).length,109);
  assert.deepEqual(state.window!.origins,{same:60,other:60});
  reserveOAuthApproval(state,'first','unrecognized',now+OAUTH_APPROVAL_WINDOW_MS);
  assert.equal(state.window!.total,1);
  assert.equal(Object.keys(state.window!.clients).length,1);
  assert.deepEqual(state.window!.origins,{direct:1});
  assert.match(approvalHandle('test-key','a','scope'),/^[a-zA-Z0-9_-]{43}$/);
  assert.notEqual(approvalHandle('test-key','a','scope'),approvalHandle('test-key','a','other-scope'));
  assert.notEqual(approvalHandle('test-key','a','scope'),approvalHandle('test-key','b','scope'));
});
