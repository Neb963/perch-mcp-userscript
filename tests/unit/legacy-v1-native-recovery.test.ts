import test from "node:test";
import assert from "node:assert/strict";
import {BrowserController} from "../../apps/userscript/src/controller.js";
import {BrowserError,snapshotRevision} from "../../apps/userscript/src/native-types.js";
import {MemoryStore} from "../../apps/userscript/src/storage.js";
import type {NativeAdapter} from "../../apps/userscript/src/adapter.js";
import type {GatewayTransport} from "../../apps/userscript/src/transport.js";

const identity={generatorId:"legacy-generator",slug:"old-generator",draftId:"draft-1"};
const files={"main.pjs":new TextEncoder().encode("legacy main"),
  "index.html":new TextEncoder().encode("<div>original</div>")};
const op={workspaceId:"old-workspace",operationId:"uncertain-operation",
  epoch:3,bindingRevision:2,tool:"save_generator",operatorEvidence:"Operator verified published output; effect remains uncertain."};
function fixture(options:{contractVersion?:number;identityMismatch?:boolean;changes?:boolean;nativeFailure?:boolean}={}){
  class IsolatedStore extends MemoryStore {
    override async get<T>(key:string):Promise<T|undefined>{
      if(key.startsWith("perch:"))throw new BrowserError("SCOPE_UNBOUND",
        "Legacy Violentmonkey local storage is unavailable in the Firefox extension.");
      return super.get<T>(key);
    }
  }
  const store=new IsolatedStore();
  let reads=0;
  const revisionPromise=snapshotRevision(identity,files);
  const adapter={
    identity:async()=>options.identityMismatch?{...identity,generatorId:"other"}:identity,
    snapshot:async()=>{
      reads++;
      if(options.nativeFailure)throw new BrowserError("UNSUPPORTED_INTERFACE","Native source readback unavailable.");
      const base=await revisionPromise;
      return {identity,files,revision:"1:"+(options.changes&&reads>=3?"b".repeat(64):base),
        dirty:false,saveState:"unsaved"};
    },
  } as unknown as NativeAdapter;
  const workspace={id:"old-workspace",revision:7,contractVersion:options.contractVersion??1,
    binding:{...identity, ...(options.contractVersion===2?{browserInstallationId:"install"}:{})},
    assignmentGeneration:1,bindingGeneration:2,epoch:3,bindingRevision:2};
  const commits:Record<string,unknown>[]=[];
  const transport={
    configuration:()=>({paired:true}),
    request:async(method:string,path:string,body?:Record<string,unknown>)=>{
      if(method==="GET"&&path==="/api/v1/admin/workspaces")
        return {items:[workspace],cursor:null};
      if(method==="POST"&&path.endsWith("/resolve")){
        commits.push({...body});return {resolution:{resolvedByOperator:true}};
      }
      throw Error("Unexpected API call "+method+" "+path);
    },
  } as unknown as GatewayTransport;
  const controller=new BrowserController(adapter,store,transport);
  return {controller,store,commits,reads:()=>reads};
}
test("old v1 operation is human-resolvable from the exact native editor when GM storage is isolated",async()=>{
  const h=fixture();
  await h.controller.reconcileOperation(op);
  assert.equal(h.commits.length,1);
  assert.equal(h.commits[0]!.acknowledgeUncertainty,true);
  assert.match(String(h.commits[0]!.observedRevision),/^1:[a-f0-9]{64}$/);
  assert.equal(h.commits[0]!.observedDigest,
    String(h.commits[0]!.observedRevision).split(":")[1]);
  assert.match(String(h.commits[0]!.evidence),/Legacy v1: native source only/);
  assert.match(String(h.commits[0]!.evidence),/effect remains uncertain/);
  assert.ok(h.reads()>=3,"two native-only readbacks follow failed legacy local observation");
});
test("native-only legacy reconciliation rejects identity mismatch, source races and unverified native reads",async()=>{
  for(const scenario of [
    {identityMismatch:true},{changes:true},{nativeFailure:true},{contractVersion:2},
  ]){
    const h=fixture(scenario);
    await assert.rejects(()=>h.controller.reconcileOperation(op));
    assert.equal(h.commits.length,0,JSON.stringify(scenario));
  }
});
test("native-only recovery requires explicit operator evidence and never retries original effects",async()=>{
  const h=fixture();
  await assert.rejects(()=>h.controller.reconcileOperation({...op,operatorEvidence:""}));
  assert.equal(h.commits.length,0);
  await h.controller.reconcileOperation(op);
  assert.equal(h.commits.length,1);
  assert.ok((await h.store.list()).every(k=>!k.startsWith("perch:workspace:")),
    "old local storage must not be modified, migrated, or silently adopted");
});
