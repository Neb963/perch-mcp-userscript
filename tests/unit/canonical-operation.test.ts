import assert from 'node:assert/strict';
import {test} from 'node:test';
import {runInNewContext} from 'node:vm';
import {
  canonicalOperationJson, captureElapsedBudget, captureElapsedDeadline, digestVersion, legacyOperationJson,
} from '../../packages/contracts/src/canonical-operation.js';
import {operationReceiptDigest, versionedReceiptDigest} from '../../apps/gateway/src/operation-store.js';
import {operationDigestMatches, validateJournalRead, validateJournalWrite} from '../../apps/extension/src/operation-journal-access.js';
import {planOperationRetention} from '../../apps/extension/src/operation-retention.js';
import type {VerifiedOperationJournal} from '../../apps/extension/src/storage-scope.js';

test('REM-R22 binary argument and receipt digests match independent UTF-8 fixtures with explicit legacy dispatch',async()=>{
  const value={'é':'e\u0301','🐦':true,z:[null,{k:1,K:2}],A:-0};
  const expected='{"A":0,"z":[null,{"K":2,"k":1}],"é":"e\u0301","🐦":true}';
  assert.equal(canonicalOperationJson(value),expected);
  assert.equal(canonicalOperationJson({A:0,z:[null,{K:2,k:1}],'🐦':true,'é':'e\u0301'}),expected);
  const bytes=new TextEncoder().encode(expected);
  const digest='v2:'+Buffer.from(await crypto.subtle.digest('SHA-256',bytes)).toString('hex');
  assert.equal(versionedReceiptDigest(value),digest);
  assert.equal(digestVersion(digest),2);
  const legacy=operationReceiptDigest(value);
  assert.equal(digestVersion(legacy),1);
  assert.notEqual(canonicalOperationJson(value),legacyOperationJson(value));
  assert.equal(await operationDigestMatches(value,null,digest),true);
  assert.equal(await operationDigestMatches(value,legacy),true);
  assert.equal(await operationDigestMatches(value,legacy,'v2:'+'0'.repeat(64)),false);
  for(const invalid of [NaN,Infinity,-Infinity,'\ud800',{'\udc00':true},[undefined],{n:undefined}])
    assert.throws(()=>canonicalOperationJson(invalid),TypeError);
});

test('REM-R22 cross-realm retained JSON has the same canonical bytes without admitting custom prototypes',async()=>{
  const text='{"z":[null,{"k":1,"K":2}],"A":-0,"é":"e\\u0301","🐦":true}';
  const foreign=runInNewContext('JSON.parse('+JSON.stringify(text)+')');
  assert.notEqual(Object.getPrototypeOf(foreign),Object.prototype);
  const local=JSON.parse(text);
  const expected=canonicalOperationJson(local);
  assert.equal(canonicalOperationJson(foreign),expected);
  assert.equal(await operationDigestMatches(foreign,null,versionedReceiptDigest(local)),true);
  const foreignNull=runInNewContext('Object.assign(Object.create(null),{b:2,a:1})');
  assert.equal(canonicalOperationJson(foreignNull),'{"a":1,"b":2}');
  const invalid=runInNewContext(`[
    new (class Custom { constructor(){this.a=1;} })(),
    new Date(0),new Map([['a',1]]),new Uint8Array([1,2]),
    Object.create({a:1}),
    Object.create(Object.assign(Object.create(null),{constructor:Object})),
    {a:NaN}, {a:undefined}
  ]`) as unknown[];
  for(const value of invalid)assert.throws(()=>canonicalOperationJson(value),TypeError);
});

test('REM-R22 elapsed budgets expire even when wall time rolls back before the first recheck',t=>{
  const start=1795000000000;
  let wall=start,elapsed=100;
  t.mock.method(Date,'now',()=>wall);
  t.mock.method(performance,'now',()=>elapsed);
  const remaining=captureElapsedBudget(start+1000);
  assert.equal(remaining(),1000);
  wall-=4000;
  elapsed=800;
  assert.equal(remaining(),300);
  elapsed=1100;
  assert.equal(remaining(),0);
  assert.equal(remaining(),0);

  wall=start;
  const adjusted=captureElapsedBudget(start+1000);
  wall+=800;
  elapsed=1200;
  assert.equal(adjusted(),200);
  wall-=4000;
  elapsed=1300;
  assert.equal(adjusted(),100);
});

test('REM-R22 backward clock steps preserve retained acknowledgements and cannot revive an observed expired deadline',async t=>{
  const wall=1795000000000;
  let now=wall;
  t.mock.method(Date,'now',()=>now);
  const operationId='11111111-1111-4111-8111-111111111111';
  const result={operationId,status:'SUCCEEDED',effectState:'VERIFIED'};
  const scope={installationId:'fixture',pairingInstanceId:'fixture-pair',workspaceId:'workspace',connectorId:'connector',
    assignmentGeneration:1,bindingGeneration:1,bindingRevision:1,epoch:1,nativeIdentityDigest:'a'.repeat(64),
    permissions:['READ_SOURCE'],expiresAt:wall+5000,tabId:1,documentId:'fixture-document'};
  const proof:VerifiedOperationJournal={scope,operationId,grantId:'fixture-grant',phase:'SUCCEEDED',mayProgress:false,
    tool:'read',deadlineMs:wall+1200,terminalDigest:operationReceiptDigest(result),terminalCanonicalDigest:versionedReceiptDigest(result)};
  const terminal={operationId,epoch:1,tool:'read',deadlineMs:proof.deadlineMs,createdAt:wall-1000,
    digest:'b'.repeat(64),status:'SUCCEEDED',segments:[],steps:[],result,resultExpiresAt:wall+5000};
  const acknowledged={...terminal,gatewayAcceptedAt:wall};
  await validateJournalWrite(terminal,acknowledged,proof);
  const expires=captureElapsedDeadline(wall+1000);
  assert.equal(expires(),false);
  now=wall+1100;
  assert.equal(expires(),true);
  now=wall-100;
  assert.equal(expires(),true);
  const restarted=JSON.parse(JSON.stringify(acknowledged));
  assert.doesNotThrow(()=>validateJournalRead(restarted,proof));
  await assert.rejects(validateJournalWrite(terminal,restarted,proof),{code:'CLOCK_SKEW'});
  const prefix='perch:binding-v2:fixture:workspace:1:1:'+scope.nativeIdentityDigest;
  const records=new Map([[prefix+':epoch:1:operation:'+operationId,restarted]]);
  assert.throws(()=>planOperationRetention(records,prefix,1,now),{code:'CLOCK_SKEW'});
  assert.deepEqual([...records.values()],[acknowledged]);
});
