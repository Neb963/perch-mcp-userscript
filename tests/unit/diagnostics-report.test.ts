import test from "node:test";
import assert from "node:assert/strict";
import { buildDiagnosticReport, type ManagerClient } from "../../apps/extension/src/editor-manager.js";
import {diagnosticReasonCode} from '../../packages/contracts/src/operation-diagnostics.js';
import {errorCodes} from '../../packages/contracts/src/errors.js';

function fixture(request: ManagerClient["request"]): ManagerClient {
  return {
    request,
    health: async () => ({
      version: "0.1.3", paired: true, configured: true,
      schemaVersion: 1, providerWritesEnabled: false,
      secretCredential: "LEAK-ME-health",
    }),
    configuration: () => ({
      origin: "https://perch-mcp.workers.dev",
      paired: true,
    }),
    diagnostics: () => ({
      events: [
        {
          at: 1795700000000,
          route: "/api/v1/admin/approvals/deadbeef-1234-1234-1234-abcdefabcdef/decision?token=LEAK-ME",
          method: "POST", code: "GATEWAY_UNAVAILABLE", status: 0, elapsedMs: 431,
          secret: "LEAK-ME-transport",
        },
      ],
      adminCredential: "LEAK-ME-credential",
    }),
    pair: async () => {},
    currentIdentity: async () => ({ generatorId: "123", draftId: "", slug: "private-editor" }),
    copy: async () => {},
    download: () => {},
  };
}
test("diagnostic export contains OAuth trace and transport failure but no credentials, handles, bodies or source", async () => {
  const client = fixture(async (method, path) => {
    assert.equal(method, "GET");
    if (path.endsWith("/state")) return {
      revision: 3, policyRevision: 4, paused: false, workspaces: 1, agents: 1,
      version: "0.1.3", adminSecret: "LEAK-ME-state",
    };
    if (path.endsWith("/diagnostics")) return {
      events: [
        {
          at: 1795700000000, route: "authorize_complete", method: "POST",
          originClass: "null", code: "COMPLETE", status: 302,
          traceId: "a4eef3e9-ce3f-40be-961f-5c2d47d50250",
          handle: "LEAK-ME-handle", oauthToken: "LEAK-ME-oauth",
        },
      ],
      secret: "LEAK-ME-gateway",
    };
    throw new Error("Unexpected route");
  });
  const result = await buildDiagnosticReport(client, "0.1.3", { connection: "connected" });
  const text = JSON.stringify(result);
  assert.ok(text.length > 500, "export must contain useful evidence, unlike 39-byte empty operation log");
  assert.match(text, /authorize_complete/);
  assert.match(text, /GATEWAY_UNAVAILABLE/);
  assert.match(text, /a4eef3e9-ce3f-40be-961f-5c2d47d50250/);
  assert.doesNotMatch(text, /LEAK-ME|deadbeef|private-editor|\/decision\?token=/);
  assert.equal((result.oauthHandoff as Record<string, unknown>).tokenExchangeObservedAfterLastRedirect, false);
});
test("offline diagnostic export stays useful and projects only stable failure codes", async () => {
  const client = fixture(async () => {
    const error = new Error("LEAK-ME exception message");
    Object.assign(error, { code: "GATEWAY_UNAVAILABLE", status: 0 });
    throw error;
  });
  client.health = async () => { throw Object.assign(new Error("LEAK-ME health"), {code:"GATEWAY_TIMEOUT"}); };
  const result = await buildDiagnosticReport(client, "0.1.3");
  const serialized = JSON.stringify(result);
  assert.match(serialized, /GATEWAY_TIMEOUT/);
  assert.match(serialized, /GATEWAY_UNAVAILABLE/);
  assert.doesNotMatch(serialized, /LEAK-ME/);
});

test('preview diagnostics export exact failure codes and timing but never user JavaScript, console or private identifiers',async()=>{
 const client=fixture(async(method,path)=>{
  if(path.endsWith('/state'))return {version:'0.1.4',revision:1,policyRevision:1};
  return {events:[]};
 });
 const previous=client.diagnostics!;
 client.diagnostics=()=>({
  ...(previous() as Record<string, unknown>),
  preview:{previewEvents:[
    {at:1795715000000,tool:'page_eval',durationMs:4100,outcome:'error',code:'UNSUPPORTED_INTERFACE',
     js:'LEAK-ME-js-body',privateConsole:'LEAK-ME-console'},
    {at:1795715001000,tool:'page_refresh',durationMs:320,outcome:'ok',code:'OK',
     source:'LEAK-ME-generator-source'},
    {at:1795715002000,tool:'exfiltrate_credentials',durationMs:12,outcome:'error',
     code:'LEAK-ME_UNSAFE',secret:'LEAK-ME-header'}
  ]},
 });
 const result=await buildDiagnosticReport(client,'0.1.6',{connection:'connected'});
 const serialized=JSON.stringify(result);
 assert.match(serialized,/page_eval/);
 assert.match(serialized,/UNSUPPORTED_INTERFACE/);
 assert.match(serialized,/page_refresh/);
 assert.doesNotMatch(serialized,/LEAK-ME|exfiltrate_credentials/);
 const events=(result.preview as {events:{tool:string;code:string}[]}).events;
 assert.equal(events.length,3);
 assert.equal(events[2]?.tool,'other');
 assert.equal(events[2]?.code,'UNKNOWN');
});


test("privileged storage diagnostics and Worker deployment evidence are bounded and secret-free",async()=>{
  const client=fixture(async()=>({events:[]}));
  const traceId="aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
  client.health=async()=>({version:"0.3.0",sourceCommit:"a".repeat(40),sourceCommitOrigin:"EMBEDDED",
    deploymentVersionId:traceId,xpiStorageDiagnosticsVersion:2,secret:"PRIVATE_HEALTH"});
  client.diagnostics=()=>({storage:{failures:[{at:1,operation:"bind",category:"LEASE_SCOPE",
    code:"SCOPE_ORIGIN_DENIED",status:403,elapsedMs:60,traceId,body:"PRIVATE_BODY",credential:"PRIVATE_TOKEN"}]}});
  const report=await buildDiagnosticReport(client,"0.3.0",{connection:"offline",reason:"Storage rejected (SCOPE_HTTP_403)"});
  assert.equal((report.health as Record<string,unknown>).sourceCommit,"a".repeat(40));
  assert.equal((report.manager as Record<string,unknown>).reasonCode,"SCOPE_HTTP_403");
  const failures=(report.storage as {failures:Record<string,unknown>[]}).failures;
  assert.deepEqual(failures,[{at:1,operation:"bind",category:"LEASE_SCOPE",code:"SCOPE_ORIGIN_DENIED",status:403,elapsedMs:60,traceId}]);
  assert.doesNotMatch(JSON.stringify(report),/PRIVATE_/);
});

test('REM-R66 operation diagnostics carry structured causes and drop private fields and oversized history',async()=>{
  const client=fixture(async()=>({events:[]}));
  const id='11111111-1111-4111-8111-111111111111';
  client.diagnostics=()=>({browser:{
    reasonCode:'LOCAL_STOPPED',
    operationTrace:{schemaVersion:1,observedAt:1795700000000,events:Array.from({length:140},(_,i)=>({
      at:1795700000000+i,stage:'SESSION_LOST',operationId:id,traceId:id,causeCode:i===139?'LOCAL_STOPPED':'PRIVATE_SOURCE',
      durationMs:i,source:'LEAK-ME-source',credentials:'LEAK-ME-token',screenshot:'LEAK-ME-pixels',
    }))},
  }});
  const report=await buildDiagnosticReport(client,'0.3.0',{connection:'paused',reason:'Stopped'},true);
  assert.equal((report.manager as {reasonCode:string}).reasonCode,'LOCAL_STOPPED');
  const traces=report.operationTrace as {local:{events:{causeCode:string|null;operationId:string}[]};gateway:{missing:string}};
  assert.equal(traces.local.events.length,100);
  assert.equal(traces.local.events[0]?.causeCode,null);
  assert.equal(traces.local.events.at(-1)?.causeCode,'LOCAL_STOPPED');
  assert.equal(traces.local.events.at(-1)?.operationId,id);
  assert.equal(traces.gateway.missing,'TRACE_UNAVAILABLE');
  assert.doesNotMatch(JSON.stringify(report),/LEAK-ME|PRIVATE_SOURCE/);
});

test('REM-R66 structured causes preserve fixed execution, storage and transport codes',()=>{
  for(const code of [...errorCodes,'LOCAL_STOPPED','DOCUMENT_UNLOADED','SESSION_REPLACED','HEARTBEAT_FAILED',
    'SOURCE_READBACK_UNAVAILABLE','IDENTITY_MIGRATION_REQUIRED','INVALID_RESPONSE','NATIVE_EFFECT_UNSETTLED',
    'STORAGE_RELEASE_UNCONFIRMED','STORAGE_UNSUPPORTED','POLL_FAILED','SCOPE_HTTP_503'])
    assert.equal(diagnosticReasonCode(code),code);
  for(const value of ['PRIVATE_SOURCE','wrapper (REVOKED)','SCOPE_HTTP_200','SCOPE_HTTP_503 actual provider body'])
    assert.equal(diagnosticReasonCode(value),null);
});
