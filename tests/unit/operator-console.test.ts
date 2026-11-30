import test from "node:test";
import assert from "node:assert/strict";
import {JSDOM} from "jsdom";
import {mountManager, exportSafeSettings, approvalPollingDelay, type ManagerClient} from "../../apps/extension/src/editor-manager.js";
import {operatorGate} from "../../apps/extension/src/operator-console.js";
import {operatorConsoleStyles} from "../../apps/extension/src/operator-console.css.js";

const tick=()=>new Promise<void>(r=>setTimeout(r,10));
async function until(predicate:()=>boolean,tries=150):Promise<void>{
  for(let i=0;i<tries;i++){if(predicate())return;await tick();}
  assert.fail("Operator action did not settle");
}
function setup(overrides:Partial<ManagerClient>={},flags=true){
  const dom=new JSDOM("<!doctype html><html><body><textarea id='draft'>Original</textarea></body></html>",
    {url:"https://perchance.org/generator#edit",pretendToBeVisual:true});
  const calls:Array<{method:string;path:string;body:unknown;idempotency?:string}>=[];
  const ws:Record<string,unknown>[]=[], connectors:Record<string,unknown>[]=[];
  let revision=1,attached=0,oldCount=3,legacyAgents=2;
  (dom.window as any).confirm=()=>true;
  const id={generatorId:"gen",slug:"generator",draftId:"",browserInstallationId:"install"};
  const client:ManagerClient={
    configuration:()=>({origin:"https://gateway.test",paired:true,browserInstallationId:"install"}),
    currentIdentity:async()=>id,
    bindingProof:async()=>({proof:"a".repeat(64)}),
    probe:async()=>({ready:true,identity:id}),
    attach:async workspace=>{attached++;manager.setStatus({connection:"connected",workspace:String(workspace.id)});},
    pair:async()=>{},health:async()=>({ok:true}),copy:async()=>{},
    download:()=>{},
    transitionReceipts:{list:async()=>[],retain:async()=>{},retire:async()=>{}},
    request:async(method,path,body,options)=>{
      calls.push({method,path,body,idempotency:options?.idempotencyKey});
      if(method==="GET"&&path.endsWith("/state"))return {
        revision,policyRevision:1,paused:false,version:"0.3.0",assignmentContractVersion:2,
        rollout:{developmentContractV2Enabled:flags,
          developmentContractV2ExecutionEnabled:flags,binaryPayloadsEnabled:flags}
      };
      if(method==="GET"&&path.endsWith("/workspaces"))return {items:[...ws],revision};
      if(method==="GET"&&path.endsWith("/connectors"))return {items:[...connectors],revision};
      if(method==="GET"&&path.endsWith("/legacy"))return {
        expectedRevision:revision,legacyWorkspaces:oldCount,legacyConnectors:legacyAgents,
        blockedWorkspaces:0,canDelete:true,automaticRetirementSupported:true};
      if(method==="GET"&&path.endsWith("/workspaces/w1/recovery"))
        return {action:"RECONNECT",blockingOperations:[]};
      if(method==="GET"&&path.includes("/workspaces/")){
        const w=ws.find(w=>path.endsWith(String(w.id)));
        if(!w)throw Object.assign(new Error("Not found"),{code:"NOT_FOUND"});
        return {...w};
      }
      if(method==="GET"&&path.includes("/receipts/"))return {result:{id:ws[0]?.id}};
      if(method==="GET"&&path.endsWith("/approvals"))return {items:[],revision};
      if(method==="GET"&&path.endsWith("/grants"))return {items:[],revision};
      if(method==="GET"&&path.endsWith("/activity"))return {items:[],revision};
      if(method==="POST"&&path.endsWith("/legacy/reset")){
        assert.deepEqual(Object.keys(body as Record<string,unknown>),["expectedRevision"]);
        assert.equal((body as any).expectedRevision,revision);
        assert.match(options?.idempotencyKey??"",/^[0-9a-f-]{36}$/);
        oldCount=0;legacyAgents=0;revision++;
        return {deletedWorkspaces:3,deletedConnectors:2,assignmentContractVersion:2};
      }
      if(method==="POST"&&path.endsWith("/workspaces")){
        const w={id:"w1",label:(body as any).label,revision:1,contractVersion:2,
          binding:null,connectorId:null,permissions:(body as any).permissions??["READ_SOURCE"],paused:false};
        ws.push(w);revision++;return w;
      }
      if(method==="POST"&&path.endsWith("/connectors")){
        const cid="c"+(connectors.length+1);
        const c={id:cid,label:(body as any).label,revision:1,contractVersion:2,
          endpoint:"https://gateway.test/mcp/"+cid,suspended:false,assignmentCount:0,permissionCeiling:(body as any).permissionCeiling};
        connectors.push(c);revision++;return c;
      }
      const move=/\/workspaces\/w1\/(assign|transfer|rebind|unassign|detach)$/.exec(path);
      if(method==="POST"&&move){
        assert.match(options?.idempotencyKey??"",/^[\da-f-]{36}$/);
        const w=ws[0]!;
        assert.equal((body as any).expectedRevision,w.revision);
        if(move[1]==="assign"||move[1]==="transfer")w.connectorId=(body as any).connectorId;
        if(move[1]==="unassign")w.connectorId=null;
        if(move[1]==="detach")w.binding=null;
        if(move[1]==="rebind"){assert.equal((body as any).bindingProof,"a".repeat(64));
          w.binding=(body as any).binding;}
        w.revision=Number(w.revision)+1;revision++;
        return {...w};
      }
      if(method==="PATCH"&&path.endsWith("/workspaces/w1")){
        Object.assign(ws[0]!,body);ws[0]!.revision=Number(ws[0]!.revision)+1;revision++;return {...ws[0]};
      }
      if(method==="POST"&&path.endsWith("/workspaces/w1/delete")){
        assert.equal((body as any).confirm,"DELETE_WORKSPACE");ws.splice(0,1);revision++;
        return {deleted:true};
      }
      if(method==="POST"&&path.endsWith("/connectors/c1/delete")){
        assert.equal((body as any).confirm,"DELETE_CONNECTOR");connectors.splice(0,1);revision++;
        return {deleted:true};
      }
      if(method==="PATCH"&&path.endsWith("/connectors/c1")){
        Object.assign(connectors[0]!,body);connectors[0]!.revision=Number(connectors[0]!.revision)+1;revision++;
        return {...connectors[0]};
      }
      throw new Error("Unexpected request: "+method+" "+path);
    },...overrides
  };
  const manager=mountManager({client,version:"0.3.0",synthetic:true,
    document:dom.window.document});
  const root=dom.window.document.querySelector<HTMLElement>("[data-perch-mcp-operator]")!.shadowRoot!;
  const click=(label:string)=>{
    const b=[...root.querySelectorAll("button")].find(b=>b.textContent?.trim()===label);
    assert.ok(b,"Missing action: "+label);assert.equal(b.disabled,false);b.click();
  };
  const input=(name:string)=>{const e=root.querySelector<HTMLInputElement>('[aria-label="'+name+'"]');
    assert.ok(e,"Missing input "+name);return e;};
  return {dom,client,manager,root,ws,connectors,calls,click,input,
    attached:()=>attached,oldCount:()=>oldCount,
    close:()=>{manager.destroy();dom.window.close();}};
}
test("operator gate distinguishes deploy mismatch from pairing and actual v2 readiness",()=>{
  assert.equal(operatorGate({},false),"PAIR");
  assert.equal(operatorGate({rollout:{}},true),"DEPLOY_V2");
  assert.equal(operatorGate({rollout:{developmentContractV2Enabled:true,
    developmentContractV2ExecutionEnabled:false}},true),"CONFIGURE_V2");
  assert.equal(operatorGate({rollout:{developmentContractV2Enabled:true,
    developmentContractV2ExecutionEnabled:true}},true),"READY");
});
test("Firefox operator UI creates Workspace, Connector, assignment and editor link without legacy flow",async()=>{
  const f=setup();
  try{
    await f.manager.open("Workspaces");
    assert.match(f.root.textContent??"",/Workspaces/);
    assert.doesNotMatch(f.root.textContent??"",/Reconnect legacy Workspace|Userscript 0.3/);
    f.input("Workspace name").value="Personal generator";
    f.click("Create Workspace");
    await until(()=>f.ws.length===1&&!!f.root.textContent?.includes("Personal generator"));
    assert.equal((f.calls.find(c=>c.method==="POST"&&c.path.endsWith("/workspaces"))!.body as any).contractVersion,2);
    f.click("Connectors");
    await until(()=>!!f.root.querySelector('[aria-label="Connector name"]'));
    f.input("Connector name").value="ChatGPT";
    f.click("Create Connector");
    await until(()=>f.connectors.length===1&&!!f.root.textContent?.includes("ChatGPT"));
    f.click("Workspaces");
    await until(()=>!!f.root.querySelector('[aria-label="Connect to"]'));
    f.click("Assign");
    await until(()=>f.ws[0]?.connectorId==="c1");
    f.click("Link this editor");
    await until(()=>!!f.ws[0]?.binding&&f.attached()===1);
    assert.equal((f.ws[0]!.binding as any).generatorId,"gen");
    assert.equal(f.dom.window.document.querySelector<HTMLTextAreaElement>("#draft")!.value,"Original");
    f.click("Connectors");
    await until(()=>f.root.textContent?.includes("ChatGPT")??false);
    assert.match(f.root.textContent??"",/Copy MCP URL/);
  }finally{f.close();}
});
test("Development profile is explicit and does not opt in to external effects",async()=>{
  const f=setup();
  try{
    await f.manager.open("Workspaces");
    f.input("Workspace name").value="Development fixture";
    assert.equal(f.input("Workspace permissions COMPUTE").checked,false);
    assert.equal(f.input("Workspace permissions CAPTURE_PREVIEW").checked,false);
    const before=f.calls.filter(c=>c.method==="POST"&&c.path.endsWith("/workspaces")).length;
    f.click("Select Development profile");
    assert.equal(f.calls.filter(c=>c.method==="POST"&&c.path.endsWith("/workspaces")).length,before);
    for(const p of ["READ_SOURCE","WRITE_SOURCE","PREVIEW_CONTROL","COMPUTE","CAPTURE_PREVIEW"])
      assert.equal(f.input("Workspace permissions "+p).checked,true,p);
    for(const p of ["PREVIEW_EXECUTE","FETCH_PUBLIC","FETCH_POST","SAVE"])
      assert.equal(f.input("Workspace permissions "+p).checked,false,p);
    f.click("Create Workspace");await until(()=>f.ws.length===1);
    assert.deepEqual((f.ws[0]!.permissions as string[]).slice().sort(),["CAPTURE_PREVIEW","COMPUTE","PREVIEW_CONTROL","READ_SOURCE","WRITE_SOURCE"]);
  }finally{f.close();}
});
test("paired gateway automatically removes legacy records without any user confirmation",async()=>{
  const f=setup();
  try{
    await f.manager.open("Settings");
    await until(()=>f.oldCount()===0);
    assert.ok(f.calls.some(c=>c.path.endsWith("/legacy/reset")&&c.method==="POST"));
    assert.doesNotMatch(f.root.textContent??"",/Type DELETE|Delete previous configuration|Accept unresolved/);
  }finally{f.close();}
});
test("disabled v2 shows actionable deployment instruction, not confusing legacy Workspace controls",async()=>{
  const f=setup({},false);
  try{
    await f.manager.open("Home" as "Workspaces");
    assert.match(f.root.textContent??"",/Gateway needs the current v2 configuration/);
    assert.doesNotMatch(f.root.textContent??"",/Reconnect legacy Workspace|Attach current editor/);
  }finally{f.close();}
});
test("single-scroll layout and no raw source leak",async()=>{
  const f=setup();
  try{
    await f.manager.open("Workspaces");
    assert.match(operatorConsoleStyles,/\.content\{[^}]*overflow-y:auto/);
    assert.match(operatorConsoleStyles,/dialog\{[^}]*overflow:hidden/);
    assert.doesNotMatch(f.root.textContent??"",/Original/);
  }finally{f.close();}
});

test("first load uses neutral loading state and does not flash an unavailable error",async()=>{
  const f=setup();
  try{
    const opening=f.manager.open("Workspaces");
    assert.match(f.root.textContent??"",/Loading your Workspace/);
    assert.doesNotMatch(f.root.textContent??"",/Could not load|unavailable|failure/i);
    await opening;
    assert.match(f.root.textContent??"",/Workspaces/);
  }finally{f.close();}
});
test("cancelled destructive changes do not mutate or claim success",async()=>{
  const f=setup();
  try{
    await f.manager.open("Workspaces");
    f.input("Workspace name").value="Keep me";
    f.click("Create Workspace");
    await until(()=>f.ws.length===1&&
      [...f.root.querySelectorAll("button")].some(b=>b.textContent==="Link this editor"&&!b.disabled));
    f.click("Link this editor");
    await until(()=>!!f.ws[0]?.binding&&
      [...f.root.querySelectorAll("button")].some(b=>b.textContent==="Detach editor"&&!b.disabled));
    (f.dom.window as any).confirm=()=>false;
    const before=f.calls.filter(c=>c.path.endsWith("/detach")).length;
    f.click("Detach editor");
    await until(()=>!![...f.root.querySelectorAll("button")].find(b=>b.textContent==="Confirm change"));
    f.click("Cancel");
    await until(()=>f.root.textContent?.includes("Cancelled.")??false);
    assert.equal(f.calls.filter(c=>c.path.endsWith("/detach")).length,before);
    assert.ok(f.ws[0]?.binding);
    assert.doesNotMatch(f.root.querySelector(".footer")?.textContent??"",/Completed./);
  }finally{f.close();}
});

test("Recovery remains in the sole new operator UI and inspects the original Workspace",async()=>{
  const f=setup();
  try{
    await f.manager.open("Workspaces");
    f.input("Workspace name").value="Recovery fixture";
    f.click("Create Workspace");
    await until(()=>f.ws.length===1);
    f.click("Recovery");
    await until(()=>f.root.textContent?.includes("Inspect operations")??false);
    assert.equal(f.dom.window.document.querySelector("[data-perch-mcp-manager]"),null,
      "Legacy manager must never be created by the Firefox operator");
    f.click("Inspect operations");
    await until(()=>f.calls.some(c=>c.path.endsWith("/workspaces/w1/recovery")));
    assert.equal(f.dom.window.document.querySelectorAll("[data-perch-mcp-operator]").length,1);
  }finally{f.close();}
});

test("in-panel approval allows only deliberate destructive actions",async()=>{
  const f=setup();
  try{
    await f.manager.open("Workspaces");
    f.input("Workspace name").value="Bound";
    f.click("Create Workspace");
    await until(()=>f.ws.length===1&&
      [...f.root.querySelectorAll("button")].some(b=>b.textContent==="Link this editor"&&!b.disabled));
    f.click("Link this editor");
    await until(()=>!!f.ws[0]?.binding&&
      [...f.root.querySelectorAll("button")].some(b=>b.textContent==="Detach editor"&&!b.disabled));
    const prior=f.calls.filter(c=>c.path.endsWith("/detach")).length;
    f.click("Detach editor");
    await until(()=>f.root.textContent?.includes("Confirm change")??false);
    assert.equal(f.calls.filter(c=>c.path.endsWith("/detach")).length,prior,
      "Confirmation must precede the backend mutation");
    f.click("Confirm change");
    await until(()=>f.ws[0]?.binding===null);
    assert.equal(f.calls.filter(c=>c.path.endsWith("/detach")).length,prior+1);
  }finally{f.close();}
});
test("navigating away cancels pending confirmation and cannot mutate a Workspace",async()=>{
  const f=setup();
  try{
    await f.manager.open("Workspaces");
    f.input("Workspace name").value="Retained";
    f.click("Create Workspace");
    await until(()=>f.ws.length===1&&
      [...f.root.querySelectorAll("button")].some(b=>b.textContent==="Link this editor"&&!b.disabled));
    f.click("Link this editor");
    await until(()=>!!f.ws[0]?.binding&&
      [...f.root.querySelectorAll("button")].some(b=>b.textContent==="Detach editor"&&!b.disabled));
    f.click("Detach editor");
    await until(()=>f.root.textContent?.includes("Confirm change")??false);
    f.click("Settings");
    await until(()=>f.root.textContent?.includes("Connection settings")??false);
    await tick();
    assert.ok(f.ws[0]?.binding,"View switch must cancel the pending destructive action");
    assert.equal(f.calls.filter(c=>c.path.endsWith("/detach")).length,0);
  }finally{f.close();}
});

test("gateway refresh failure revokes stale management controls without hiding offline Settings",async()=>{
  const f=setup();
  try{
    await f.manager.open("Workspaces");
    assert.ok(f.root.querySelector('[aria-label="Workspace name"]'));
    f.client.request=async()=>{throw new Error("Gateway offline");};
    await f.manager.refresh();
    assert.match(f.root.textContent??"",/Remote changes are disabled/);
    assert.equal(f.root.querySelector('[aria-label="Workspace name"]'),null);
    f.click("Settings");
    assert.match(f.root.textContent??"",/Export debug report/);
    assert.match(f.root.textContent??"",/HTTPS gateway/);
  }finally{f.close();}
});

test("operator home completes first Workspace, Connector, assignment, Binding and URL",async()=>{
  let copied="";
  const f=setup({copy:async text=>{copied=text;}});
  try{
    await f.manager.open();
    assert.match(f.root.textContent??"",/Connect this editor/);
    assert.equal(f.input("Workspace name").value,"generator");
    f.click("Create Workspace");
    await until(()=>f.ws.length===1&&
      !!f.root.querySelector('[aria-label="Connector name"]')&&
      [...f.root.querySelectorAll("button")].some(b=>b.textContent==="Create Connector"&&!b.disabled));
    assert.equal(f.input("Connector name").value,"ChatGPT");
    f.click("Create Connector");
    await until(()=>f.connectors.length===1&&
      [...f.root.querySelectorAll("button")].some(b=>b.textContent==="Assign Connector"&&!b.disabled));
    f.click("Assign Connector");
    await until(()=>f.ws[0]?.connectorId==="c1"&&
      [...f.root.querySelectorAll("button")].some(b=>b.textContent==="Link this editor"&&!b.disabled));
    f.click("Link this editor");
    await until(()=>!!f.ws[0]?.binding&&
      [...f.root.querySelectorAll("button")].some(b=>b.textContent==="Copy MCP URL"&&!b.disabled));
    f.click("Copy MCP URL");
    await until(()=>copied==="https://gateway.test/mcp/c1");
    assert.equal(f.dom.window.document.querySelector<HTMLTextAreaElement>("#draft")!.value,"Original");
  }finally{f.close();}
});

test("unresolved legacy configuration retires automatically with no confirmation",async()=>{
  const f=setup();
  const original=f.client.request;
  let retired=0;
  f.client.request=async(method,path,body,options)=>{
    if(method==="GET"&&path.endsWith("/legacy"))
      return {expectedRevision:1,legacyWorkspaces:retired?0:3,legacyConnectors:retired?0:2,
        blockedWorkspaces:retired?0:1,automaticRetirementSupported:true};
    if(method==="POST"&&path.endsWith("/legacy/reset")){
      assert.deepEqual(body,{expectedRevision:1});
      assert.ok(options?.idempotencyKey);
      retired++;
      return {deletedWorkspaces:3,deletedConnectors:2,retiredUncertainWorkspaces:1};
    }
    return original(method,path,body,options);
  };
  try{
    await f.manager.open("Home" as "Workspaces");
    await until(()=>retired===1);
    assert.doesNotMatch(f.root.textContent??"",/Type DELETE|Confirm change|Acknowledge unresolved/);
    assert.ok(f.root.querySelector('[aria-label="Workspace name"]'));
  }finally{f.close();}
});

test("v2 Workspaces can be configured while execution is disabled",async()=>{
  const f=setup();
  const original=f.client.request;
  f.client.request=async(method,path,body,options)=>{
    const value=await original(method,path,body,options);
    if(method==="GET"&&path.endsWith("/state"))
      return {...value as Record<string,unknown>,rollout:{
        developmentContractV2Enabled:true,
        developmentContractV2ExecutionEnabled:false,binaryPayloadsEnabled:false}};
    return value;
  };
  try{
    await f.manager.open("Home" as "Workspaces");
    assert.match(f.root.textContent??"",/MCP execution is disabled/);
    assert.ok(f.root.querySelector('[aria-label="Workspace name"]'));
    f.click("Create Workspace");
    await until(()=>f.ws.length===1);
    assert.equal((f.ws[0] as any).contractVersion,2);
  }finally{f.close();}
});

test("lost extension pairing is recovered through an isolated credential prompt and resumed",async()=>{
  const f=setup();
  let paired=false,paused=true,recovered=0,resumed=0,shownPurpose="";
  const oldRequest=f.client.request;
  f.client.configuration=()=>({origin:"https://gateway.test",paired,browserInstallationId:"install"});
  f.client.promptSecret=async purpose=>{
    shownPurpose=purpose;
    return "test-only-recovery-value-never-logged-000000000000000000000000";
  };
  f.client.recover=async(origin,secret)=>{
    assert.equal(origin,"https://gateway.test");
    assert.equal(secret,"test-only-recovery-value-never-logged-000000000000000000000000");
    recovered++;paired=true;
  };
  f.client.request=async(method,path,body,opts)=>{
    if(method==="GET"&&path.endsWith("/state")){
      const state=await oldRequest(method,path,body,opts);
      return {...state as Record<string,unknown>,paused,policyRevision:7};
    }
    if(method==="POST"&&path.endsWith("/pause")){
      assert.deepEqual(body,{expectedRevision:7,paused:false});
      resumed++;paused=false;
      return {paused:false,policyRevision:8};
    }
    return oldRequest(method,path,body,opts);
  };
  try{
    await f.manager.open("Settings");
    assert.match(f.root.textContent??"",/Already paired this gateway previously/);
    assert.ok([...f.root.querySelectorAll("button")].some(b=>b.textContent==="Recover existing gateway"));
    f.click("Recover existing gateway");
    f.click("Confirm change");
    await until(()=>recovered===1&&!!f.root.textContent?.includes("Execution paused"));
    assert.equal(shownPurpose,"recovery");
    assert.doesNotMatch(f.root.textContent??"",/test-only-recovery-value-never-logged/);
    assert.match(f.root.textContent??"",/Previous Grants and leases were revoked/);
    f.click("Resume gateway");
    await until(()=>resumed===1&&!paused);
    assert.doesNotMatch(f.root.textContent??"",/Execution paused/);
    assert.equal(f.dom.window.document.querySelector<HTMLTextAreaElement>("#draft")?.value,"Original");
  }finally{f.close();}
});
test("cancelled recovery makes no write, leaves pairing untouched",async()=>{
  const f=setup();
  let attempted=0;
  f.client.configuration=()=>({origin:"https://gateway.test",paired:false});
  f.client.promptSecret=async purpose=>{assert.equal(purpose,"recovery");return null;};
  f.client.recover=async()=>{attempted++;};
  try{
    await f.manager.open("Settings");
    f.click("Recover existing gateway");
    f.click("Confirm change");
    await until(()=>f.root.textContent?.includes("Cancelled.")??false);
    assert.equal(attempted,0);
    assert.match(f.root.textContent??"",/Pair new gateway/);
  }finally{f.close();}
});
test("recovery remains reachable when saved credentials are rejected by Registry",async()=>{
  const f=setup();
  f.client.recover=async()=>{};
  f.client.promptSecret=async()=>null;
  f.client.request=async()=>{throw Object.assign(new Error("Gateway rejected credentials"),{code:"AUTH_REQUIRED"});};
  try{
    await f.manager.open("Settings");
    assert.match(f.root.textContent??"",/Gateway rejected credentials/);
    assert.ok([...f.root.querySelectorAll("button")].some(b=>b.textContent==="Recover existing gateway"));
    assert.match(f.root.textContent??"",/Replace pairing credentials/);
  }finally{f.close();}
});
test("missing origin is rejected locally without prompting for a recovery secret",async()=>{
  const f=setup();
  let prompted=0,invoked=0;
  f.client.configuration=()=>({origin:"",paired:false});
  f.client.promptSecret=async()=>{prompted++;return "secret";};
  f.client.recover=async()=>{invoked++;};
  try{
    await f.manager.open("Settings");
    f.click("Recover existing gateway");
    await until(()=>f.root.textContent?.includes("Enter the HTTPS gateway origin before recovery.")??false);
    assert.equal(prompted,0);
    assert.equal(invoked,0);
  }finally{f.close();}
});
test("failed recovery does not claim pairing or hide subsequent recovery action",async()=>{
  const f=setup();
  f.client.configuration=()=>({origin:"https://gateway.test",paired:false});
  f.client.promptSecret=async()=> "synthetic-secret-not-persisted-in-document";
  f.client.recover=async()=>{throw Object.assign(new Error("Recovery rejected by gateway"),{code:"AUTH_REQUIRED"});};
  try{
    await f.manager.open("Settings");
    f.click("Recover existing gateway");
    f.click("Confirm change");
    await until(()=>f.root.textContent?.includes("Recovery secret rejected")??false);
    assert.match(f.root.textContent??"",/RECOVERY_SECRET in Cloudflare/);
    assert.match(f.root.textContent??"",/Recover existing gateway/);
    assert.doesNotMatch(f.root.textContent??"",/synthetic-secret-not-persisted-in-document/);
  }finally{f.close();}
});

test("bootstrap-consumed pairing error points to recovery instead of repeated pairing",async()=>{
  const f=setup();
  f.client.configuration=()=>({origin:"https://gateway.test",paired:false});
  f.client.promptSecret=async purpose=>{assert.equal(purpose,"bootstrap");return "synthetic-bootstrap-not-shown";};
  f.client.recover=async()=>{};
  f.client.pair=async()=>{throw Object.assign(new Error("Already paired"),{code:"BOOTSTRAP_CONSUMED"});};
  try{
    await f.manager.open("Settings");
    f.click("Pair new gateway");
    await until(()=>f.root.textContent?.includes("This gateway is already paired. Use Recover existing gateway instead.")??false);
    assert.ok([...f.root.querySelectorAll("button")].some(b=>b.textContent==="Recover existing gateway"));
    assert.doesNotMatch(f.root.textContent??"",/synthetic-bootstrap-not-shown/);
  }finally{f.close();}
});

test("consumed recovery secret directs rotation without claiming success",async()=>{
  const f=setup();
  f.client.configuration=()=>({origin:"https://gateway.test",paired:false});
  f.client.promptSecret=async()=>"test-only-secret-never-printed-in-operator-console";
  f.client.recover=async()=>{throw Object.assign(new Error("Already consumed"),{code:"RECOVERY_CONSUMED"});};
  try{
    await f.manager.open("Settings");
    f.click("Recover existing gateway");
    f.click("Confirm change");
    await until(()=>f.root.textContent?.includes("This recovery secret has already been used")??false);
    assert.match(f.root.textContent??"",/Rotate RECOVERY_SECRET/);
    assert.match(f.root.textContent??"",/Recover existing gateway/);
    assert.doesNotMatch(f.root.textContent??"",/test-only-secret-never-printed-in-operator-console/);
  }finally{f.close();}
});

test("paired gateway requiring local approval cannot expose link/approval actions; one trusted Setup action restores Home",async()=>{
  let approved=false,opened=0;
  const f=setup({localPairingStatus:async()=>approved,openPairingSetup:async()=>{opened++;}});
  try{
    await f.manager.open("Workspaces");
    assert.match(f.root.textContent??"",/Approve this gateway in Firefox/);
    assert.equal(f.root.querySelector('[aria-label="Workspace name"]'),null);
    assert.match(f.root.textContent??"",/Do not recover again/);
    f.click("Open Firefox pairing setup");await until(()=>opened===1);
    approved=true;
    await f.manager.refresh();
    assert.match(f.root.textContent??"",/Connect this editor/);
    assert.ok(f.root.querySelector('[aria-label="Workspace name"]'));
    assert.equal(f.calls.filter(x=>x.path.endsWith("/recover")).length,0);
  }finally{f.close();}
});
test("unpaired Settings preserves entered gateway across refresh and displays canonical selected tab",async()=>{
  const f=setup({configuration:()=>({origin:"",paired:false})});
  try{
    await f.manager.open("Settings");
    const input=f.input("HTTPS gateway");input.value="https://gateway.test";
    input.dispatchEvent(new f.dom.window.Event("input"));
    f.click("Recovery");await f.manager.refresh();
    assert.equal(f.root.querySelector('[role="tab"][aria-selected="true"]')?.textContent,"Recovery");
    f.click("Settings");
    assert.equal(f.input("HTTPS gateway").value,"https://gateway.test");
    assert.equal(f.root.querySelector('[role="tab"][aria-selected="true"]')?.textContent,"Settings");
  }finally{f.close();}
});

test("recovered paused Workspace resumes and connects only the intended Binding",async()=>{
  const f=setup();
  try{
    f.connectors.push({id:"c1",label:"ChatGPT",contractVersion:2,revision:1,suspended:false,endpoint:"https://gateway.test/mcp/c1"});
    f.ws.push({id:"w1",label:"Recovered",contractVersion:2,revision:1,paused:true,connectorId:"c1",
      assignmentGeneration:1,bindingGeneration:1,binding:{generatorId:"gen",slug:"generator",draftId:"",browserInstallationId:"install"}});
    await f.manager.open("Home" as "Workspaces");
    f.click("Resume and connect");
    await until(()=>f.attached()===1&&f.root.textContent?.includes("Connected to generator")===true);
    assert.equal(f.ws[0]!.paused,false);
    assert.equal(f.calls.filter(c=>c.method==="PATCH"&&c.path.endsWith("/workspaces/w1")).length,1);
    assert.equal(f.calls.filter(c=>c.path.endsWith("/rebind")).length,0);
  }finally{f.close();}
});

test("offline retained recovery lists, inspects and exports only the chosen exact scope without Gateway traffic",async()=>{
  const scope={id:"scope-a",installationId:"install",workspaceId:"w1",assignmentGeneration:2,
    bindingGeneration:3,epoch:4,nativeIdentityDigest:"identity",journalCount:1,stageCount:0,checkpointCount:1};
  const inspected:string[]=[],exported:string[]=[],downloads:string[]=[];
  const f=setup({
    request:async()=>{throw new Error("Gateway offline");},
    localRecoveryScopes:async()=>[scope],
    inspectLocalRecovery:async id=>{inspected.push(id);return {scope,revision:"rev",records:[{
      id:"journal-a",kind:"JOURNAL",state:"UNKNOWN",baseRevision:"rev",paths:[],acknowledgement:null}]};},
    exportLocalRecovery:async id=>{exported.push(id);return "{}";},
    listCheckpoints:async()=>[{id:"cp",revision:"rev",createdAt:1,pinned:false}],
    download:name=>{downloads.push(name);}
  });
  try{
    await f.manager.open("Settings");
    f.click("Recovery");
    assert.match(f.root.textContent??"",/Gateway status is unavailable/);
    f.click("List retained local scopes");
    await until(()=>!!f.root.querySelector('[aria-label="Retained Binding and Epoch"]'));
    f.click("Inspect retained scope");
    await until(()=>f.root.textContent?.includes("Checkpoints")??false);
    assert.deepEqual(inspected,["scope-a"]);
    assert.match(f.root.textContent??"",/journal-a/);
    f.click("Export selected local evidence");
    f.click("Confirm change");
    await until(()=>downloads.length===1);
    assert.deepEqual(exported,["scope-a"]);
    assert.deepEqual(downloads,["perch-local-recovery.json"]);
    assert.equal(f.calls.length,0);
  }finally{f.close();}
});
test("retained recovery cannot acknowledge a Hold after selection changes",async()=>{
  const first={id:"a",installationId:"install",workspaceId:"w1",assignmentGeneration:2,
    bindingGeneration:3,epoch:4,nativeIdentityDigest:"identity",journalCount:1,stageCount:0,checkpointCount:0};
  let acknowledged=0;
  const f=setup({localRecoveryScopes:async()=>[first,{...first,id:"b",epoch:5}],
    inspectLocalRecovery:async()=>({scope:first,revision:"rev",records:[{
      id:"journal-a",kind:"JOURNAL",state:"UNKNOWN",baseRevision:"rev",paths:[],acknowledgement:"exact-token"}]}),
    resolveRetainedLocalHold:async()=>{acknowledged++;}
  });
  try{
    await f.manager.open("Recovery");
    f.click("List retained local scopes");
    await until(()=>!!f.root.querySelector('[aria-label="Retained Binding and Epoch"]'));
    f.click("Inspect retained scope");
    await until(()=>f.root.textContent?.includes("Review local Hold")??false);
    f.click("Review local Hold");
    const confirm=[...f.root.querySelectorAll("button")].find(b=>b.textContent==="Confirm change")!;
    assert.ok(confirm);
    const picker=f.root.querySelector<HTMLSelectElement>('[aria-label="Retained Binding and Epoch"]')!;
    picker.value="b";picker.dispatchEvent(new f.dom.window.Event("change"));
    confirm.click();
    await until(()=>f.root.textContent?.includes("Cancelled.")??false);
    assert.equal(acknowledged,0);
  }finally{f.close();}
});

test("offline Settings exports source and validates the exact local host list without Gateway calls",async()=>{
  let hosts=["example.com"],saved=0;
  const downloads:string[]=[];
  const f=setup({request:async()=>{throw new Error("Gateway offline");},
    fetchHosts:async()=>hosts,setFetchHosts:async values=>{hosts=values;saved++;},
    sourceBackup:async()=>({version:2,files:{}}),download:name=>{downloads.push(name);}
  });
  try{
    await f.manager.open("Settings");
    f.click("Load approved fetch hosts");
    const area=f.root.querySelector<HTMLTextAreaElement>('[aria-label="Exact approved public hostnames"]')!;
    await until(()=>!area.disabled);
    assert.equal(area.value,"example.com");
    for(const invalid of ["https://example.com","*.trusted.net","127.0.0.1","localhost","service.internal","trusted.net:443","trusted.net/path","user@trusted.net"]){
      area.value=invalid;f.click("Save approved fetch hosts");await until(()=>f.root.textContent?.includes("Enter exact public hostnames only")??false);
      assert.equal(saved,0);assert.deepEqual(hosts,["example.com"]);
    }
    area.value="EXAMPLE.NET\nexample.net";
    f.click("Save approved fetch hosts");
    await until(()=>saved===1&&[...f.root.querySelectorAll("button")].some(b=>b.textContent==="Export source backup separately"&&!b.disabled));
    assert.deepEqual(hosts,["example.net"]);
    f.click("Export source backup separately");
    f.click("Confirm change");
    await until(()=>downloads.length===1);
    assert.deepEqual(downloads,["perch-mcp-source-backup.json"]);
    assert.equal(f.calls.length,0);
  }finally{f.close();}
});

test("recovery revocation consent can be declined before the isolated secret prompt",async()=>{
  let prompted=0,attempted=0;
  const f=setup({configuration:()=>({origin:"https://gateway.test",paired:false}),
    promptSecret:async()=>{prompted++;return "test-only";},recover:async()=>{attempted++;}});
  try{
    await f.manager.open("Settings");f.click("Recover existing gateway");
    assert.match(f.root.textContent??"",/revokes previous Grants and leases/);
    f.click("Cancel");await until(()=>f.root.textContent?.includes("Cancelled.")??false);
    assert.equal(prompted,0);assert.equal(attempted,0);
  }finally{f.close();}
});

test("offline local disconnect requires consent and leaves retained evidence available",async()=>{
  let paired=true,disconnected=0;
  const f=setup({configuration:()=>({origin:"https://gateway.test",paired,browserInstallationId:"install"}),
    request:async()=>{throw new Error("Gateway offline");},
    disconnect:async()=>{disconnected++;paired=false;}});
  try{
    await f.manager.open("Settings");f.click("Disconnect this installation locally");
    f.click("Cancel");await until(()=>f.root.textContent?.includes("Cancelled.")??false);
    assert.equal(disconnected,0);
    f.click("Disconnect this installation locally");f.click("Confirm change");
    await until(()=>!paired&&!!f.root.textContent?.includes("Pair new gateway"));
    assert.equal(disconnected,1);assert.equal(f.calls.length,0);
  }finally{f.close();}
});
test("Activity tab exports only allowlisted receipt metadata and can list local attachments",async()=>{
  const downloads:Array<{name:string;data:string|Uint8Array}>=[];
  const f=setup({localArtifacts:async()=>[{id:"a",name:"private.txt",workspaceId:"w1",bytes:4,createdAt:1}],
    download:(name,data)=>{downloads.push({name,data});}});
  const original=f.client.request;
  f.client.request=async(method,path,body,options)=>path.endsWith("/activity")?{
    revision:1,items:[{operationId:"op",workspaceId:"w1",tool:"read",phase:"SUCCEEDED",timestamp:1,durationMs:3,
      args:{secret:"must-not-export"}}],cursor:null}:original(method,path,body,options);
  try{
    await f.manager.open("Activity");
    assert.match(f.root.textContent??"",/Operation op/);
    f.click("Export displayed operation activity");
    await until(()=>downloads.length===1&&[...f.root.querySelectorAll("button")].some(b=>b.textContent==="List local attachments"&&!b.disabled));
    assert.equal(downloads[0]?.name,"perch-mcp-activity.json");
    assert.doesNotMatch(String(downloads[0]?.data),/must-not-export/);
    f.click("List local attachments");await until(()=>f.root.textContent?.includes("private.txt")??false);
  }finally{f.close();}
});

test("late preflight cannot submit Connector creation after leaving its original view",async()=>{
  const f=setup();
  let release:(value:unknown)=>void=()=>{},held=false;
  try{
    await f.manager.open("Agents");
    const original=f.client.request;
    f.client.request=async(method,path,body,opts)=>{
      if(method==="GET"&&path.endsWith("/state")&&!held){
        held=true;return new Promise(resolve=>{release=resolve;});
      }
      return original(method,path,body,opts);
    };
    f.input("Connector name").value="Do not create";
    f.click("Create Connector");await until(()=>held);
    f.click("Settings");
    release({revision:1});
    await until(()=>f.root.textContent?.includes("No new action was submitted")??false);
    assert.equal(f.connectors.length,0);
    assert.equal(f.calls.filter(c=>c.method==="POST"&&c.path.endsWith("/connectors")).length,0);
  }finally{f.close();}
});

test("explicit permission creation retains restricted defaults and does not silently add effect permissions",async()=>{
  const f=setup();
  try{
    await f.manager.open("Workspaces");
    f.input("Workspace name").value="Scoped project";
    assert.equal(f.input("Workspace permissions SAVE").checked,false);
    f.input("Workspace permissions COMPUTE").checked=true;
    f.click("Create Workspace");
    await until(()=>f.ws.length===1);
    const request=f.calls.find(x=>x.method==="POST"&&x.path.endsWith("/workspaces"))!;
    assert.deepEqual((request.body as any).permissions,["READ_SOURCE","WRITE_SOURCE","PREVIEW_CONTROL","COMPUTE"]);
    await until(()=>!!f.root.textContent?.includes("Scoped project"));
    f.click("Connectors");
    await until(()=>!!f.root.querySelector('[aria-label="Connector name"]'));
    f.input("Connector name").value="Restricted client";
    f.click("Create Connector");
    await until(()=>f.connectors.length===1);
    assert.deepEqual(f.connectors[0]!.permissionCeiling,["READ_SOURCE","WRITE_SOURCE","PREVIEW_CONTROL"]);
  }finally{f.close();}
});
test("Workspace transfer requires exact original and destination identities; cancellation is inert",async()=>{
  const f=setup();
  try{
    f.ws.push({id:"w1",label:"Original",revision:1,contractVersion:2,connectorId:"c1",binding:{generatorId:"gen",slug:"generator",draftId:"",browserInstallationId:"install"},permissions:["READ_SOURCE"],paused:false});
    f.connectors.push({id:"c1",label:"Old",revision:1,contractVersion:2,endpoint:"https://gateway.test/mcp/c1"},
      {id:"c2",label:"New",revision:1,contractVersion:2,endpoint:"https://gateway.test/mcp/c2"});
    await f.manager.open("Workspaces");
    f.click("Transfer");
    assert.match(f.root.textContent??"",/Transfer Original \(w1\) from Old \(c1\) to New \(c2\)/);
    assert.match(f.root.textContent??"",/draft ""/);
    f.click("Cancel");
    await until(()=>!f.root.querySelector('[aria-label="Confirm operation"]'));
    assert.equal(f.ws[0]!.connectorId,"c1");
    assert.equal(f.calls.some(c=>c.path.endsWith("/transfer")),false);
    await tick();f.click("Transfer");f.click("Confirm change");
    await until(()=>f.ws[0]!.connectorId==="c2");
    const call=f.calls.find(c=>c.path.endsWith("/transfer"))!;
    assert.deepEqual(call.body,{expectedRevision:1,expectedConnectorRevision:1,connectorId:"c2",expectedDestinationConnectorRevision:1,acknowledgeDirty:true});
    assert.match(call.idempotency??"",/^[0-9a-f-]{36}$/);
  }finally{f.close();}
});

test("compact local table filtering, sorting and pagination issue no Gateway requests",async()=>{
  const f=setup();
  try{
    for(let i=0;i<30;i++)f.ws.push({id:"w"+(i+1),label:"Project "+String(i).padStart(2,"0"),revision:1,contractVersion:2,permissions:["READ_SOURCE"],paused:false});
    await f.manager.open("Workspaces");
    const calls=f.calls.length;
    const filter=f.input("Filter Workspaces");
    filter.value="Project 10";filter.dispatchEvent(new f.dom.window.Event("input"));
    assert.match(f.root.textContent??"",/1 of 30/);
    assert.equal(f.root.querySelectorAll('table[aria-label="Workspaces"] tbody tr:not(.compact-expanded)').length,1);
    filter.value="none";filter.dispatchEvent(new f.dom.window.Event("input"));
    assert.match(f.root.textContent??"",/No matching workspaces/);
    filter.value="";filter.dispatchEvent(new f.dom.window.Event("input"));
    f.click("Name");
    assert.equal(f.root.querySelector('th[aria-sort]')?.getAttribute("aria-sort"),"descending");
    const size=f.root.querySelector<HTMLSelectElement>('[aria-label="Workspaces page size"]')!;
    size.value="10";size.dispatchEvent(new f.dom.window.Event("change"));
    assert.match(f.root.textContent??"",/30 of 30 · Page 1\/3/);
    f.click("Next page");assert.match(f.root.textContent??"",/Page 2\/3/);
    assert.equal(f.calls.length,calls);
  }finally{f.close();}
});


test("pairing replacement fences an in-flight Connector preflight even at the same origin and installation",async()=>{
  let pairing="first";
  const f=setup({configuration:()=>({origin:"https://gateway.test",paired:true,browserInstallationId:"install",pairingInstanceId:pairing})});
  let release:(value:unknown)=>void=()=>{},held=false;
  try{
    await f.manager.open("Agents");
    const original=f.client.request;
    f.client.request=async(method,path,body,opts)=>{
      if(method==="GET"&&path.endsWith("/state")&&!held){held=true;return new Promise(resolve=>{release=resolve;});}
      return original(method,path,body,opts);
    };
    f.input("Connector name").value="Stale";f.click("Create Connector");await until(()=>held);
    pairing="replacement";release({revision:1});
    await until(()=>f.root.textContent?.includes("No new action was submitted")??false);
    assert.equal(f.connectors.length,0);
    await f.manager.refresh();
    assert.equal(f.calls.some(c=>c.method==="POST"&&c.path.endsWith("/connectors")),false);
  }finally{f.close();}
});

test("Recovery does not reuse an inspection across pairing or Workspace revision and reports unknown storage blockers",async()=>{
  let pairing="first";
  const f=setup({configuration:()=>({origin:"https://gateway.test",paired:true,browserInstallationId:"install",pairingInstanceId:pairing})});
  f.ws.push({id:"w1",label:"Recovery test",revision:1,contractVersion:2});
  const original=f.client.request;
  f.client.request=async(method,path,body,opts)=>path.endsWith("/w1/recovery")?
    {action:"WAIT_FOR_STORAGE",blockingOperationsKnown:false,blockingOperations:[]}:original(method,path,body,opts);
  try{
    await f.manager.open("Workspaces");f.click("Recovery");f.click("Inspect operations");
    await until(()=>f.root.textContent?.includes("Blocking operations are not fully known")??false);
    assert.doesNotMatch(f.root.textContent??"",/No blocking operation was returned/);
    f.ws[0]!.revision=2;await f.manager.refresh();
    assert.doesNotMatch(f.root.textContent??"",/WAIT_FOR_STORAGE/);
    f.click("Inspect operations");await until(()=>f.root.textContent?.includes("WAIT_FOR_STORAGE")??false);
    pairing="replacement";await f.manager.refresh();
    assert.doesNotMatch(f.root.textContent??"",/WAIT_FOR_STORAGE/);
    assert.match(f.root.textContent??"",/No recovery status inspected/);
  }finally{f.close();}
});


test("background view cannot dispatch a stale Connector mutation and refreshes when visible",async()=>{
  const f=setup();let visibility="visible";
  Object.defineProperty(f.dom.window.document,"visibilityState",{configurable:true,get:()=>visibility});
  try{
    await f.manager.open("Agents");const before=f.calls.length;
    f.input("Connector name").value="Background";
    const old=[...f.root.querySelectorAll("button")].find(b=>b.textContent==="Create Connector")!;
    visibility="hidden";f.dom.window.document.dispatchEvent(new f.dom.window.Event("visibilitychange"));
    old.click();await tick();assert.equal(f.calls.length,before);
    assert.equal(f.root.querySelector('[aria-label="Connector name"]'),null);
    visibility="visible";f.dom.window.document.dispatchEvent(new f.dom.window.Event("visibilitychange"));
    await until(()=>!!f.root.querySelector('[aria-label="Connector name"]'));
    assert.equal(f.connectors.length,0);
  }finally{f.close();}
});


test("production console closes its ShadowRoot and rejects synthetic launcher, credential and keyboard actions",async()=>{
  const dom=new JSDOM("<!doctype html><body></body>",{url:"https://perchance.org/generator#edit",pretendToBeVisual:true});
  let captured:ShadowRoot|undefined,prompts=0,writes=0;
  const attach=dom.window.Element.prototype.attachShadow;
  dom.window.Element.prototype.attachShadow=function(options){captured=attach.call(this,options);return captured;};
  const client:ManagerClient={configuration:()=>({origin:"https://gateway.test",paired:false}),currentIdentity:async()=>({generatorId:"gen",slug:"gen",draftId:""}),request:async()=>{writes++;throw new Error("Denied");},health:async()=>({ok:true}),promptSecret:async()=>{prompts++;return "x".repeat(44);},pair:async()=>{writes++;},copy:async()=>{},download:()=>{}};
  const manager=mountManager({document:dom.window.document,client,version:"0.3.0"});
  try{
    assert.equal(dom.window.document.querySelector("[data-perch-mcp-operator]")!.shadowRoot,null);
    captured!.querySelector<HTMLButtonElement>(".launcher")!.click();await tick();
    assert.equal(captured!.querySelector("dialog")!.open,false);
    await manager.open("Settings");
    [...captured!.querySelectorAll("button")].find(b=>b.textContent==="Pair new gateway")!.click();
    captured!.querySelector('[aria-selected="true"]')!.dispatchEvent(new dom.window.KeyboardEvent("keydown",{key:"Home",bubbles:true}));
    await tick();assert.equal(prompts,0);assert.equal(writes,0);
    assert.equal(captured!.querySelector('[aria-selected="true"]')!.textContent,"Settings");
    assert.equal(captured!.querySelector('input[type=password]'),null);
  }finally{manager.destroy();dom.window.close();}
});

test("hostile labels remain text and forged Connector endpoints cannot be copied",async()=>{
  const copies:string[]=[];const f=setup({copy:async url=>{copies.push(url);}});
  f.connectors.push({id:"c1",label:"<script>bad()</script>",contractVersion:2,revision:1,endpoint:"https://attacker.example/?token=secret"});
  try{await f.manager.open("Agents");assert.equal(f.root.querySelector("script,img"),null);assert.match(f.root.textContent??"",/<script>bad\(\)<\/script>/);
    assert.equal([...f.root.querySelectorAll("button")].some(b=>b.textContent==="Copy MCP URL"),false);
    assert.equal(copies.length,0);assert.doesNotMatch(f.root.textContent??"",/token=secret/);
    f.connectors[0]!.endpoint="https://gateway.test/mcp/c1";await f.manager.refresh();f.click("Copy MCP URL");await until(()=>copies.length===1);
    assert.deepEqual(copies,["https://gateway.test/mcp/c1"]);
  }finally{f.close();}
});

test("pagination rejects mixed Registry revisions; local detail expansion does not issue reads",async()=>{
  const f=setup();const original=f.client.request;let revision=7;
  const row=(id:string,label:string)=>({id,label,contractVersion:2,revision:1,permissions:["READ_SOURCE"]});
  f.client.request=async(method,path,body,opts)=>path.endsWith("/workspaces")?{items:[row("w1","First page")],revision:7,cursor:"100"}:path.endsWith("/workspaces?cursor=100")?{items:[row("w2","Second page")],revision,cursor:null}:original(method,path,body,opts);
  try{await f.manager.open("Workspaces");assert.match(f.root.textContent??"",/Second page/);const before=f.calls.length;f.click("More");assert.equal(f.calls.length,before);
    revision=8;await f.manager.refresh();assert.match(f.root.textContent??"",/Registry changed during pagination/);assert.equal(f.root.querySelector('[aria-label="Workspace name"]'),null);
  }finally{f.close();}
});

test("exact operation recovery requires inspection evidence and acknowledgement; never resolves a running operation",async()=>{
  const resolutions:Record<string,unknown>[]=[];const f=setup({reconcileOperation:async op=>{resolutions.push(op);}});
  f.ws.push({id:"w1",label:"Recovery",revision:1,contractVersion:2});
  const original=f.client.request;
  f.client.request=async(method,path,body,opts)=>path.endsWith("/w1/recovery")?{action:"RECONCILE",blockingOperations:[{operationId:"running",tool:"write",phase:"RUNNING",epoch:1,bindingRevision:1,resolvable:false},{operationId:"uncertain",tool:"save_generator",phase:"UNKNOWN",epoch:2,bindingRevision:3,resolvable:true}]}:original(method,path,body,opts);
  try{await f.manager.open("Workspaces");f.click("Recovery");f.click("Inspect operations");await until(()=>f.root.textContent?.includes("ID: uncertain")??false);
    assert.equal([...f.root.querySelectorAll("button")].filter(b=>b.textContent==="Record resolution").length,1);
    f.click("Record resolution");await until(()=>f.root.textContent?.includes("Inspection evidence and acknowledgement")??false);assert.equal(resolutions.length,0);
    f.input("Inspection evidence").value="Reviewed original provider and draft evidence";f.root.querySelector<HTMLInputElement>('input[type=checkbox]')!.checked=true;
    f.click("Record resolution");f.click("Confirm change");await until(()=>resolutions.length===1);
    assert.deepEqual(resolutions[0],{workspaceId:"w1",operationId:"uncertain",epoch:2,bindingRevision:3,tool:"save_generator",phase:"UNKNOWN",operatorEvidence:"Reviewed original provider and draft evidence"});
    assert.equal(f.calls.some(c=>/\/admit|\/reply|save_generator/.test(c.path)),false);
  }finally{f.close();}
});

test("retained Resource archive and unpublished drafts are independently exported without authoring",async()=>{
  const downloads:{name:string;data:string|Uint8Array}[]=[];
  const retained={schemaVersion:1,documents:[{documentId:"one",body:"private draft one"},{documentId:"two",body:"private draft two"}]};
  const f=setup({localDrafts:async()=>retained,exportResources:async()=>new Uint8Array([80,75,3,4]),download:(name,data)=>{downloads.push({name,data});}});
  const original=f.client.request;f.client.request=async(method,path,body,opts)=>{const out=await original(method,path,body,opts);return path.endsWith("/state")?{...out as object,libraryRevision:3}:out;};
  try{await f.manager.open("Settings");f.click("Inspect retained unpublished drafts");await until(()=>f.root.textContent?.includes("2 retained unpublished drafts")??false);
    f.click("Export unpublished Resource drafts");f.click("Confirm change");await until(()=>downloads.length===1);
    assert.deepEqual(JSON.parse(String(downloads[0]!.data)),retained);
    f.click("Export legacy Resource archive");f.click("Confirm change");await until(()=>downloads.length===2);
    assert.equal(downloads[1]!.name,"perch-resource-archive.zip");assert.deepEqual(Array.from(downloads[1]!.data as Uint8Array),[80,75,3,4]);
    assert.equal([...f.root.querySelectorAll('[role=tab]')].some(e=>e.textContent==="Library"),false);
    assert.equal(f.calls.some(c=>c.path.includes("/resources")),false);
    await assert.rejects(f.manager.open("Library" as never),/Unknown operator section/);
  }finally{f.close();}
});

test("settings export excludes pairing identity and credentials; approval polling remains bounded",()=>{
  const exported=JSON.parse(exportSafeSettings({origin:"https://gateway.test",paired:true,browserInstallationId:"private",pairingInstanceId:"private-pair",...{adminCredential:"secret",executionCredential:"secret2"}},"0.3.0"));
  assert.deepEqual(Object.keys(exported).sort(),["gatewayOrigin","requiresPairing","requiresRebind","schemaVersion","version"]);assert.equal(exported.requiresPairing,true);assert.equal(exported.requiresRebind,true);assert.doesNotMatch(JSON.stringify(exported),/secret|private/);
  assert.equal(approvalPollingDelay(0,0,0),4000);assert.equal(approvalPollingDelay(0,30000,0),null);assert.equal(approvalPollingDelay(1,3600000,0),4000);assert.equal(approvalPollingDelay(0,30000,1),8000);assert.equal(approvalPollingDelay(0,30000,2),16000);assert.equal(approvalPollingDelay(0,30000,4),60000);assert.equal(approvalPollingDelay(0,30000,5),null);assert.equal(approvalPollingDelay(0,30000,1,300000),300000);assert.equal(approvalPollingDelay(1,30000,5,300000),null);
});

test("closing the sole console preserves the native draft and removes the dialog on destroy",async()=>{
  const f=setup();
  try{
    await f.manager.open("Workspaces");
    f.manager.close();
    assert.equal(f.root.querySelector("dialog")?.open,false);
    assert.equal(f.dom.window.document.querySelector<HTMLTextAreaElement>("#draft")!.value,"Original");
    f.manager.destroy();
    assert.equal(f.dom.window.document.querySelector("[data-perch-mcp-operator]"),null);
  }finally{f.dom.window.close();}
});

test("bootstrap validates exact HTTPS origin before prompting and a cancelled prompt never pairs",async()=>{
  let prompts=0,pairs=0;
  const f=setup({configuration:()=>({origin:"",paired:false}),promptSecret:async()=>{prompts++;return null;},pair:async()=>{pairs++;}});
  try{
    await f.manager.open("Settings");
    f.input("HTTPS gateway").value="https://gateway.test/path";
    f.click("Pair new gateway");await until(()=>!f.root.querySelector<HTMLButtonElement>('button.primary')?.disabled);
    assert.equal(prompts,0);assert.equal(pairs,0);
    f.input("HTTPS gateway").value="https://gateway.test";
    f.click("Pair new gateway");await until(()=>f.root.textContent?.includes("Cancelled.")??false);
    assert.equal(prompts,1);assert.equal(pairs,0);assert.equal(f.root.querySelector('input[type=password]'),null);
  }finally{f.close();}
});

test("lost resume acknowledgement is verified by exact Binding readback without replay",async()=>{
  const f=setup();
  f.connectors.push({id:"c1",label:"ChatGPT",contractVersion:2,revision:1,suspended:false,endpoint:"https://gateway.test/mcp/c1"});
  f.ws.push({id:"w1",label:"Recovered",contractVersion:2,revision:1,paused:true,connectorId:"c1",assignmentGeneration:1,bindingGeneration:1,binding:{generatorId:"gen",slug:"generator",draftId:"",browserInstallationId:"install"}});
  const original=f.client.request;
  f.client.request=async(method,path,body,opts)=>{
    const out=await original(method,path,body,opts);
    if(method==="PATCH"&&path.endsWith("/workspaces/w1"))throw new Error("Response lost after commit");
    return out;
  };
  try{
    await f.manager.open("Workspaces");
    f.click("Resume and connect");await until(()=>f.attached()===1);
    assert.equal(f.ws[0]!.paused,false);
    assert.equal(f.calls.filter(c=>c.method==="PATCH"&&c.path.endsWith("/workspaces/w1")).length,1);
  }finally{f.close();}
});

test("a different installation must explicitly link rather than claim a native lease",async()=>{
  const f=setup();
  f.ws.push({id:"w1",label:"Other installation",contractVersion:2,revision:1,connectorId:"c1",binding:{generatorId:"gen",slug:"generator",draftId:"",browserInstallationId:"other"}});
  try{
    await f.manager.open("Workspaces");
    assert.ok([...f.root.querySelectorAll("button")].some(b=>b.textContent==="Link a different editor"));
    assert.equal([...f.root.querySelectorAll("button")].some(b=>b.textContent==="Connect"),false);
    assert.equal(f.attached(),0);
  }finally{f.close();}
});

test("expired OAuth approval is visible but cannot dispatch a decision",async()=>{
  const f=setup();
  f.connectors.push({id:"c1",label:"ChatGPT",contractVersion:2,revision:1,suspended:false,endpoint:"https://gateway.test/mcp/c1"});
  const original=f.client.request;
  f.client.request=async(method,path,body,opts)=>path.endsWith("/approvals")?{items:[{id:"a1",agentId:"c1",state:"pending",kind:"oauth",code:"expired",clientId:"client",redirectUri:"https://client.test/cb",audience:"https://gateway.test/mcp/c1",digest:"a".repeat(64),scope:["mcp"],permissionSnapshot:["READ_SOURCE"],revision:1,expiresAt:Date.now()-1000}],revision:1}:original(method,path,body,opts);
  try{
    await f.manager.open("Agents");
    assert.match(f.root.textContent??"",/Request expired. Restart authorization./);
    assert.equal([...f.root.querySelectorAll("button")].some(b=>/^(Approve|Deny)$/.test(b.textContent??"")),false);
    assert.equal(f.calls.some(c=>c.method==="POST"&&c.path.includes("/approvals/")),false);
  }finally{f.close();}
});

test("local stop while Gateway is unavailable acknowledges possible dispatched effects",async()=>{
  let stopped=0;
  const f=setup({request:async()=>{throw new Error("Gateway offline");},pauseLocal:async()=>{stopped++;}});
  try{
    await f.manager.open("Workspaces");f.click("Stop this tab");await until(()=>stopped===1);
    assert.match(f.root.textContent??"",/Previously dispatched effects may still complete/);
  }finally{f.close();}
});

test("late Gateway snapshot cannot replace a newer section",async()=>{
  const f=setup();const original=f.client.request;let release:((value:unknown)=>void)|undefined;
  try{
    f.client.request=async(method,path,body,opts)=>{
      if(method==="GET"&&path.endsWith("/workspaces")&&!release)return new Promise(resolve=>{release=resolve;});
      return original(method,path,body,opts);
    };
    const stale=f.manager.open("Workspaces");await until(()=>!!release);
    await f.manager.open("Agents");
    release!({items:[{id:"stale",label:"Stale Workspace",revision:1,contractVersion:2}],revision:1});
    await stale;
    assert.equal(f.root.querySelector('[role=tab][aria-selected=true]')?.textContent,"Connectors");
    assert.doesNotMatch(f.root.textContent??"",/Stale Workspace/);
  }finally{f.close();}
});

test("Workspace details expose only exact observed Activity and verified revisions without extra requests",async()=>{
  const f=setup();const known="sha256:"+"a".repeat(64);
  f.ws.push({id:"w1",label:"Studio",revision:1,contractVersion:2,epoch:3,bindingRevision:2,bindingGeneration:2,assignmentGeneration:1,binding:{generatorId:"gen",slug:"generator",draftId:"",browserInstallationId:"install"},sourceRevision:{value:known,verified:true},previewRevision:{value:known,verified:false},savedRevision:{value:null,verified:false}});
  const original=f.client.request;
  f.client.request=async(method,path,body,opts)=>path.endsWith("/activity")?{items:[
    {workspaceId:"w1",operationId:"foreign",epoch:4,bindingRevision:2,phase:"SUCCEEDED",tool:"save_generator",timestamp:100},
    {workspaceId:"w1",operationId:"original",epoch:3,bindingRevision:2,phase:"UNKNOWN",tool:"write",timestamp:1}
  ],revision:1}:original(method,path,body,opts);
  try{
    await f.manager.open("Workspaces");
    assert.match(f.root.textContent??"",/SourceRevision: sha256:a{64}/);
    assert.match(f.root.textContent??"",/PreviewRevision: UNKNOWN \(no verified native readback\)/);
    assert.match(f.root.textContent??"",/SavedRevision: UNKNOWN \(no verified native readback\)/);
    assert.match(f.root.textContent??"",/Last result: UNKNOWN/);
    await f.manager.open("Activity");await f.manager.open("Workspaces");
    const before=f.calls.length;f.click("More");
    assert.equal(f.calls.length,before);
    assert.match(f.root.textContent??"",/Last result \(observed .*\): UNKNOWN · write/);
    assert.doesNotMatch(f.root.textContent??"",/Last result \(observed .*\): SUCCEEDED · save_generator/);
    f.ws[0]!.binding=null;f.manager.setStatus({connection:"connected",workspace:"w1"});await f.manager.refresh();
    assert.match(f.root.textContent??"",/Native draft: Unbound/);
    assert.match(f.root.textContent??"",/Last result: UNKNOWN/);
    assert.equal([...f.root.querySelectorAll(".pill")].some(p=>p.textContent==="Connected"),false);
  }finally{f.close();}
});

test("TAB_BUSY routes directly to Recovery without retrying the attach",async()=>{
  let attempts=0;
  const f=setup({attach:async()=>{attempts++;throw Object.assign(new Error("Active lease"),{code:"TAB_BUSY"});}});
  f.connectors.push({id:"c1",label:"ChatGPT",contractVersion:2,revision:1,suspended:false,endpoint:"https://gateway.test/mcp/c1"});
  f.ws.push({id:"w1",label:"Held",revision:1,contractVersion:2,connectorId:"c1",binding:{generatorId:"gen",slug:"generator",draftId:"",browserInstallationId:"install"}});
  const original=f.client.request;
  f.client.request=async(method,path,body,opts)=>path.endsWith("/recovery")?{action:"WAIT_FOR_LEASE",activeLease:{epoch:8,expiresAt:Date.now()+180000},blockingOperations:[]}:original(method,path,body,opts);
  try{
    await f.manager.open("Workspaces");f.click("Connect");await until(()=>f.root.querySelector('[role=tab][aria-selected=true]')?.textContent==="Recovery");
    await until(()=>[...f.root.querySelectorAll("button")].some(b=>b.textContent==="Inspect operations"&&!b.disabled));
    f.click("Inspect operations");await until(()=>f.root.textContent?.includes("WAIT_FOR_LEASE")??false);
    assert.match(f.root.textContent??"",/Another editor holds the lease/);assert.equal(attempts,1);
  }finally{f.close();}
});

test("exact retained acknowledgement identifies one journal and never clears its peers",async()=>{
  const scope={id:"scope-a",installationId:"install",workspaceId:"w1",assignmentGeneration:2,bindingGeneration:3,epoch:4,nativeIdentityDigest:"identity",journalCount:2,stageCount:0,checkpointCount:0};
  const calls:unknown[][]=[];
  const f=setup({localRecoveryScopes:async()=>[scope],inspectLocalRecovery:async()=>({scope,revision:"rev",records:[
    {id:"journal-a",kind:"JOURNAL",state:"UNKNOWN",baseRevision:"rev",paths:[],acknowledgement:"token-a"},
    {id:"journal-b",kind:"JOURNAL",state:"PARTIAL",baseRevision:"rev",paths:[],acknowledgement:"token-b"}
  ]}),resolveRetainedLocalHold:async(...args)=>{calls.push(args);}});
  try{
    await f.manager.open("Recovery");f.click("List retained local scopes");await until(()=>!!f.root.querySelector('[aria-label="Retained Binding and Epoch"]'));
    f.click("Inspect retained scope");await until(()=>f.root.textContent?.includes("journal-b")??false);
    f.click("Review local Hold");f.click("Confirm change");await until(()=>calls.length===1);
    assert.deepEqual(calls[0]!.slice(0,3),["scope-a","journal-a","token-a"]);
    assert.equal(calls.length,1);
  }finally{f.close();}
});

test("Settings reports verified rollout and rejects stale truth after a Gateway refresh failure",async()=>{
  const f=setup(),original=f.client.request;let offline=false;
  f.client.request=async(method,path,body,opts)=>{
    if(offline)throw new Error("Gateway offline");
    const out=await original(method,path,body,opts);
    return path.endsWith("/state")?{...out as object,rollout:{developmentContractV2Enabled:true,developmentContractV2ExecutionEnabled:false,canonicalStorageMode:"native",binaryPayloadsEnabled:true,pushNotificationsEnabled:false,admissionBudgetEnabled:false,oauthGrantPersistence:"UNTIL_REVOKED",oauthAccessTokenTtlSeconds:2073600}}:out;
  };
  try{
    await f.manager.open("Settings");
    assert.match(f.root.textContent??"",/Execution: Disabled/);assert.match(f.root.textContent??"",/Canonical storage: native/);
    assert.match(f.root.textContent??"",/OAuth authorization: Until explicitly revoked/);
    offline=true;await f.manager.refresh();
    assert.match(f.root.textContent??"",/Gateway contract, storage, transport and capability status: UNKNOWN/);
    assert.doesNotMatch(f.root.textContent??"",/Canonical storage: native/);
  }finally{f.close();}
});

test("Workspaces and Agents display single gateway capability projection and non-elevating Grant reauthorization route",async()=>{
  const f=setup(),original=f.client.request;
  f.connectors.push({id:"c1",label:"Dev Connector",revision:1,contractVersion:2,
    endpoint:"https://gateway.test/mcp/c1",suspended:false,assignmentCount:1,
    permissionCeiling:["READ_SOURCE","WRITE_SOURCE","PREVIEW_CONTROL","COMPUTE","CAPTURE_PREVIEW"]});
  f.ws.push({id:"w1",label:"Workspace One",revision:1,contractVersion:2,connectorId:"c1",paused:false,
    binding:{generatorId:"g1",slug:"g1",draftId:"",browserInstallationId:"install"},
    permissions:["READ_SOURCE","WRITE_SOURCE","PREVIEW_CONTROL","COMPUTE","CAPTURE_PREVIEW"],
    effectivePermissions:["READ_SOURCE","WRITE_SOURCE","PREVIEW_CONTROL","COMPUTE","CAPTURE_PREVIEW"],
    readinessReason:"HEARTBEAT_NOT_SOURCE_PROOF",
    developmentProfile:{permitted:true,missingPermissions:[],ready:false,reason:"HEARTBEAT_NOT_SOURCE_PROOF"},
    capabilities:{
      sourceRead:{permitted:true,availability:"READY",reason:"OBSERVED_CAPABILITY"},
      sourceWrite:{permitted:true,availability:"READY",reason:"OBSERVED_CAPABILITY"},
      preview:{permitted:true,availability:"READY",reason:"OBSERVED_CAPABILITY"},
      capture:{permitted:true,availability:"UNQUALIFIED",reason:"NO_CURRENT_QUALIFICATION"},
      compute:{permitted:true,availability:"NOT_SUPPORTED",reason:"INTERFACE_NOT_SUPPORTED"},
      save:{permitted:false,availability:"DENIED",reason:"MISSING_PERMISSION"},
    }});
  f.client.request=async(method,path,body,opts)=>{
    if(method==="GET"&&path.endsWith("/grants"))
      return {items:[{id:"grant-old",agentId:"c1",clientId:"ChatGPT",audience:"https://gateway.test/mcp/c1",
        state:"active",contractVersion:2,expiresAt:null,revision:1,
        permissions:["READ_SOURCE","WRITE_SOURCE","PREVIEW_CONTROL"]}],revision:1};
    return original(method,path,body,opts);
  };
  try{
    await f.manager.open("Workspaces");
    f.click("More");
    const wsText=f.root.textContent??"";
    assert.match(wsText,/Capture: Unqualified/);
    assert.match(wsText,/Compute: Not supported/);
    assert.match(wsText,/Save: Denied \(missing permission\)/);

    await f.manager.open("Agents");
    const agentsText=f.root.textContent??"";
    assert.match(agentsText,/Missing Development permissions: COMPUTE, CAPTURE_PREVIEW/);
    assert.match(agentsText,/Existing Grants never expand automatically\. Reauthorize: revoke this Grant and reconnect OAuth in your MCP client\./);
  }finally{f.close();}
});
