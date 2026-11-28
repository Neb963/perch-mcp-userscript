import {test} from "node:test";
import assert from "node:assert/strict";
import {buildExtensionDebugReport,serializeExtensionDebugReport}
  from "../../apps/extension/src/diagnostic-report.js";

test("offline XPI report includes only explicitly allowlisted status and bounded aggregates",()=>{
  const report=buildExtensionDebugReport({
    generatedAt:"2026-11-28T21:00:00.000Z",
    version:"0.3.0",firefoxMajor:153,
    activation:{mode:"ACTIVE",enabled:true,revision:7,hasInstallationId:true},
    requestPending:false,pairingInspected:true,pairingApproved:true,
    recovery:{inspected:true,scopes:2,holds:3,stagedWrites:4,checkpoints:5},
    lastFailure:{stage:"pairing",code:"PAIRING_DENIED"},
  });
  assert.deepEqual(report.extension,{version:"0.3.0",firefoxMajor:153});
  assert.deepEqual(report.runtime,{
    requestPending:false,activationMode:"ACTIVE",activationRevision:7,
    enabled:true,installationIdentityPresent:true,
  });
  assert.deepEqual(report.pairing,{inspected:true,approved:true});
  assert.deepEqual(report.recovery,{
    inspected:true,scopes:2,holds:3,stagedWrites:4,checkpoints:5,
  });
  assert.deepEqual(report.lastFailure,{stage:"pairing",code:"PAIRING_DENIED"});
  assert.equal(report.generatedAt,"2026-11-28T21:00:00.000Z");
});

test("unauthorized extra keys, exception text, URLs, secrets and nested values cannot leak",()=>{
  const secret="top-secret-token-should-not-appear";
  const report=serializeExtensionDebugReport({
    generatedAt:secret,version:secret,firefoxMajor:secret,
    activation:{mode:secret,revision:1,enabled:true,
      hasInstallationId:true,installationId:secret,source:secret},
    pairingInspected:true,pairingApproved:false,
    recovery:{inspected:true,scopes:1,holds:0,stagedWrites:0,
      checkpoints:0,workspaceId:secret,raw:secret},
    lastFailure:{stage:"pairing",code:secret,message:secret,traceId:secret},
    arbitrary:secret,
  } as unknown as Parameters<typeof serializeExtensionDebugReport>[0]);
  assert.ok(!report.includes(secret));
  assert.ok(!report.includes('"installationId":'));
  assert.ok(!report.includes('"workspaceId":'));
  assert.deepEqual(JSON.parse(report).lastFailure,{stage:"pairing",code:"UNKNOWN"});
  assert.equal(JSON.parse(report).extension.version,"unknown");
  assert.equal(JSON.parse(report).runtime.activationMode,"UNKNOWN");
  assert.equal(JSON.parse(report).generatedAt,null);
  // A syntactically code-like credential must never leak merely because it
  // matches the uppercase error-code grammar.
  const uppercase=serializeExtensionDebugReport({lastFailure:{
    stage:"activation",code:"THISISANOPAQUESECRET123456"}});
  assert.equal(JSON.parse(uppercase).lastFailure.code,"UNKNOWN");
  assert.ok(!uppercase.includes("THISISANOPAQUESECRET123456"));
});

test("missing background, invalid counts and uninspected pairing fail to unknown, never assert success",()=>{
  const report=buildExtensionDebugReport({
    activation:null,
    recovery:{inspected:false,scopes:-1,holds:1e20,stagedWrites:NaN,checkpoints:2.5},
    pairingInspected:false,pairingApproved:true,
    lastFailure:{stage:"unknown",code:"TOKEN"},
  });
  assert.deepEqual(report.pairing,{inspected:false,approved:false});
  assert.deepEqual(report.recovery,{
    inspected:false,scopes:null,holds:null,stagedWrites:null,checkpoints:null,
  });
  assert.equal(report.lastFailure,null);
  assert.equal(report.runtime && (report.runtime as {activationMode:string}).activationMode,"UNKNOWN");
  assert.equal((report.runtime as {enabled:boolean}).enabled,false);
});
