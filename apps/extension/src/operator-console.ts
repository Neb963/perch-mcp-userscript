import type {ManagerClient, ManagerConfiguration, ManagerHandle, ManagerIdentity, ManagerOptions, ManagerStatus, WorkspaceTransitionReceipt} from "./editor-manager.js";
import {v2Permissions,v2DefaultPermissions,developmentProfilePermissions} from "../../../packages/contracts/src/target.js";
import {approvalPollingDelay,buildDiagnosticReport,exportSafeSettings} from "./editor-manager.js";
import {validatePublicFetchUrl} from "./public-fetch.js";
import {operatorConsoleStyles} from "./operator-console.css.js";

declare const __PERCH_RELEASE_COMMIT__:string;
const xpiBuildId=typeof __PERCH_RELEASE_COMMIT__==="string"?__PERCH_RELEASE_COMMIT__.slice(0,12):"development";
type Row=Record<string,unknown>;
type Tab="Home"|"Workspaces"|"Agents"|"Activity"|"Recovery"|"Settings";
const ADMIN="/api/v1/admin";
const asRow=(v:unknown):Row=>v&&typeof v==="object"&&!Array.isArray(v)?v as Row:{};
const str=(v:unknown):string=>typeof v==="string"?v:"";
const count=(v:unknown):number=>typeof v==="number"&&Number.isSafeInteger(v)&&v>=0?v:0;
const codeOf=(v:unknown):string=>v&&typeof v==="object"&&"code" in v?str((v as Row).code):"";
const errorOf=(v:unknown):string=>v instanceof Error?v.message:"The operation could not be verified.";
/** Input failure cannot have committed a gateway effect; preserve the form. */
class OperatorInputError extends Error {}
const isV2=(w:Row):boolean=>w.contractVersion===2;
const exactNative=(b:Row):string=>str(b.generatorId)+" · draft "+JSON.stringify(str(b.draftId))+
  " · installation "+str(b.browserInstallationId);
const verifiedClean=(w:Row):boolean=>{
  const observation=asRow(w.observation),when=count(observation.observedAt);
  return !!w.binding&&observation.epoch===w.epoch&&observation.dirty===false&&
    when>0&&when<=Date.now()&&Date.now()-when<60000;
};
const revisionText=(v:unknown):string=>{
  const r=asRow(v),value=str(r.value);
  return r.verified===true&&/^sha256:[a-f0-9]{64}$/.test(value)
    ?value:"UNKNOWN (no verified native readback)";
};
const capabilityLabels:[string,string][]=[
  ["sourceRead","Source read"],["sourceWrite","Source write"],["preview","Preview"],
  ["capture","Capture"],["compute","Compute"],["save","Save"],
];
const formatAvailability=(v:unknown):string=>
  v==="READY"?"Ready":v==="DENIED"?"Denied (missing permission)":
  v==="OFFLINE"?"Offline":v==="UNQUALIFIED"?"Unqualified":
  v==="TEMPORARY_FAILURE"?"Temporarily unavailable":v==="NOT_SUPPORTED"?"Not supported":"Unknown";
const missingDev=(perms:unknown):string[]=>
  Array.isArray(perms)?developmentProfilePermissions.filter(p=>!perms.includes(p)):[...developmentProfilePermissions];
const profileSummary=(perms:unknown):string=>{
  if(!Array.isArray(perms))return "Permissions unknown";
  const missing=missingDev(perms);
  const optIns=["PREVIEW_EXECUTE","FETCH_PUBLIC","FETCH_POST","SAVE"].filter(p=>perms.includes(p));
  const base=missing.length?"Restricted profile (missing "+missing.join(", ")+")":"Development profile";
  return base+(optIns.length?" + opt-ins ("+optIns.join(", ")+")":"");
};
export function operatorGate(state:Row,paired:boolean):"PAIR"|"DEPLOY_V2"|"CONFIGURE_V2"|"READY" {
  if(!paired)return "PAIR";
  const rollout=asRow(state.rollout);
  if(rollout.developmentContractV2Enabled!==true)return "DEPLOY_V2";
  return rollout.developmentContractV2ExecutionEnabled===true?"READY":"CONFIGURE_V2";
}
const sameScope=(a:ManagerConfiguration,b:ManagerConfiguration):boolean=>a.origin===b.origin&&a.paired===b.paired&&
  a.browserInstallationId===b.browserInstallationId&&a.pairingInstanceId===b.pairingInstanceId;
const recoveryFingerprint=(scope:ManagerConfiguration,w:Row):string=>JSON.stringify([scope.origin,scope.browserInstallationId,scope.pairingInstanceId,w.id,w.revision,w.epoch,w.bindingGeneration,w.assignmentGeneration,w.binding]);
interface Snapshot {
  scope:ManagerConfiguration;
  state:Row;
  workspaces:Row[];
  connectors:Row[];
  legacy:Row;
  approvals:Row[];
  approvalError?:string;
  grants:Row[];
  grantError?:string;
  activity:Row[];
  activityRevision?:number;
  activityCursor?:string;
  activityError?:string;
  identity?:ManagerIdentity;
  pending:WorkspaceTransitionReceipt[];
  pendingError?:string;
}
function arr(v:unknown):Row[]{return Array.isArray(v)?v.map(asRow):[];}
function exactEditor(w:Row,id:ManagerIdentity|undefined):boolean{
  if(!id)return false;
  const b=asRow(w.binding);
  return !!w.binding && b.generatorId===id.generatorId&&
    b.draftId===id.draftId&&b.browserInstallationId===id.browserInstallationId;
}
/**
 * A task-oriented operator surface. No direct browser privilege or page-realm
 * access: every remote action goes through the existing scoped ManagerClient.
 * It is visually independent from the historical, retained recovery manager.
 */
export function mountOperatorConsole(options:ManagerOptions):ManagerHandle {
  const doc=options.document??document,client=options.client;
  const node=<K extends keyof HTMLElementTagNameMap>(tag:K,text?:string,cls?:string):HTMLElementTagNameMap[K]=>{
    const n=doc.createElement(tag);if(text!==undefined)n.textContent=text;if(cls)n.className=cls;return n;
  };
  const host=node("div");host.dataset.perchMcpOperator="1";
  const shadow=host.attachShadow({mode:options.synthetic===true?"open":"closed"});
  const style=node("style");style.textContent=operatorConsoleStyles;shadow.append(style);
  const launcher=node("button","Perch MCP","launcher");launcher.type="button";
  const dialog=node("dialog");dialog.setAttribute("aria-label","Perch MCP");
  const head=node("header",undefined,"header"),brand=node("strong","Perch MCP","brand");
  const subtitle=node("span","Setup and connections","subtitle");
  const spacer=node("span",undefined,"spacer"),closeButton=node("button","Close");
  head.append(brand,subtitle,spacer,closeButton);
  const nav=node("nav");nav.setAttribute("aria-label","Sections");
  const main=node("main",undefined,"content");main.tabIndex=-1;main.setAttribute("role","tabpanel");
  const footer=node("footer",undefined,"footer");
  const notice=node("span","Ready","notice"),refreshButton=node("button","Refresh");
  notice.setAttribute("role","status");notice.setAttribute("aria-live","polite");
  footer.append(notice,refreshButton);
  dialog.append(head,nav,main,footer);shadow.append(launcher,dialog);
  (options.root??doc.body??doc.documentElement).append(host);
  let opened=false,destroyed=false,busy=false,requestSerial=0,abort:AbortController|undefined;
  let lastRefreshSucceeded=false,actionCurrent:(()=>boolean)|undefined;
  let approvalTimer:ReturnType<typeof setTimeout>|undefined,approvalAbort:AbortController|undefined;
  let approvalStarted=0,approvalFailures=0;
  let current:Snapshot|undefined,selected:Tab=client.configuration().paired?"Home":"Settings";
  let chosenWorkspaceId="",chosenConnectorId="";
  const tableState=new Map<string,{query:string;descending:boolean;page:number;size:number;expanded:Set<string>}>();
  let recoveredHere=false;
  let localApproval:"approved"|"required"|"unknown"=client.localPairingStatus?"unknown":"approved";
  let setupOpened=false,originDraft="";
  let legacyRetirementKey:string|undefined,legacyRetirementRevision:number|undefined;
  let legacyRetirementInFlight:Promise<void>|undefined;
  let legacyRetirementScope:ManagerConfiguration|undefined;
  let legacyRetirementError:string|undefined;
  /** A management write is retried only using its original idempotency key.
   * Each new Registry revision gets an independent intent.
   */
  async function retireLegacy(record:Row,scope:ManagerConfiguration):Promise<boolean>{
    if(!legacyRetirementScope||!sameScope(legacyRetirementScope,scope)){
      legacyRetirementScope=scope;legacyRetirementKey=undefined;legacyRetirementRevision=undefined;
      legacyRetirementInFlight=undefined;legacyRetirementError=undefined;
    }
    const active=()=>!!legacyRetirementScope&&sameScope(legacyRetirementScope,scope)&&sameScope(client.configuration(),scope);
    const total=count(record.legacyWorkspaces)+count(record.legacyConnectors);
    if(!total){legacyRetirementError=undefined;legacyRetirementKey=undefined;return false;}
    if(record.automaticRetirementSupported!==true){
      legacyRetirementError="Gateway update required for automatic legacy cleanup.";
      return false;
    }
    if(!Number.isSafeInteger(record.expectedRevision)){
      legacyRetirementError="Legacy cleanup needs a valid Registry revision.";
      return false;
    }
    if(!legacyRetirementKey||legacyRetirementRevision!==record.expectedRevision){
      legacyRetirementKey=crypto.randomUUID();
      legacyRetirementRevision=Number(record.expectedRevision);
    }
    if(!legacyRetirementInFlight){
      const key=legacyRetirementKey,expectedRevision=legacyRetirementRevision;
      const flight=client.request("POST",ADMIN+"/legacy/reset",
        {expectedRevision},{idempotencyKey:key}).then(()=>{
          if(active())legacyRetirementError=undefined;
        }).catch(e=>{
          if(active())legacyRetirementError="Old configuration cleanup was not confirmed ("+
            (codeOf(e)||"NETWORK_OR_GATEWAY_FAILURE")+").";
        }).finally(()=>{if(legacyRetirementInFlight===flight)legacyRetirementInFlight=undefined;});
      legacyRetirementInFlight=flight;
    }
    await legacyRetirementInFlight;
    return active()&&!legacyRetirementError;
  }
  let status:ManagerStatus={connection:client.configuration().paired?"offline":"unpaired"};
  const recoveryDetails=new Map<string,{fingerprint:string;remote:Row;local?:Row;localError?:string}>();
  let observedActivity:{scope:ManagerConfiguration;at:number;rows:Row[]}|undefined;
  function invalidateScope():void{
    if(current&&!sameScope(current.scope,client.configuration())){
      current=undefined;lastRefreshSucceeded=false;recoveryDetails.clear();observedActivity=undefined;
      chosenWorkspaceId="";chosenConnectorId="";tableState.clear();
      localApproval=client.localPairingStatus?"unknown":"approved";
      status={connection:client.configuration().paired?"offline":"unpaired"};
    }
  }
  let pendingConfirm:{cancel:()=>void}|undefined;
  const tabs:Tab[]=["Home","Workspaces","Agents","Activity","Recovery","Settings"];
  const tabButtons=new Map<Tab,HTMLButtonElement>();
  function feedback(message:string,failed=false):void {
    notice.textContent=message;notice.className="notice"+(failed?" error":" success");
    options.onError?.(failed?new Error(message):undefined);
  }
  function actionButton(label:string,callback:()=>Promise<void|boolean>,kind="",refreshAfter=true):HTMLButtonElement{
    const b=node("button",label,kind);
    b.type="button";b.disabled=busy;if(busy)b.dataset.busyDisabled="true";
    b.addEventListener("click",event=>{
      if((event.isTrusted||options.synthetic===true)&&main.contains(b))void execute(b,callback,refreshAfter);
    });
    return b;
  }
  function button(label:string,callback:()=>void,kind=""):HTMLButtonElement{
    const b=node("button",label,kind);b.type="button";
    b.addEventListener("click",event=>{
      if((event.isTrusted||options.synthetic===true)&&shadow.contains(b))callback();
    });return b;
  }
  function text(parent:HTMLElement,message:string,cls=""):HTMLElement{
    const p=node("p",message,cls);parent.append(p);return p;
  }
  function section(parent:HTMLElement,title:string,cls="card"):HTMLElement{
    const box=node("section",undefined,cls);box.append(node("h3",title));parent.append(box);return box;
  }
  function field(label:string,value="",type="text"): {label:HTMLLabelElement;input:HTMLInputElement} {
    const l=node("label",undefined,"field"),input=node("input");
    l.append(node("span",label),input);input.type=type;input.value=value;
    input.setAttribute("aria-label",label);
    return {label:l,input};
  }
  function select(label:string,items:Array<{value:string;label:string}>) {
    const l=node("label",undefined,"field"),input=node("select");
    input.setAttribute("aria-label",label);l.append(node("span",label),input);
    for(const item of items){const o=node("option",item.label);o.value=item.value;input.append(o);}
    return {label:l,input};
  }
  function actions(parent:HTMLElement,...items:HTMLElement[]):void{
    const row=node("div",undefined,"actions");row.append(...items);parent.append(row);
  }
  /** Confirmation stays inside the extension-owned dialog. Browser window
   * confirm() is unreliable after network awaits and may be suppressed.
   * Any view transition or document hide cancels pending authorization.
   */
  function confirmOperator(message:string):Promise<boolean>{
    pendingConfirm?.cancel();
    if(!opened||destroyed||actionCurrent&&!actionCurrent())return Promise.resolve(false);
    return new Promise<boolean>(resolve=>{
      const panel=node("section",undefined,"confirm");
      panel.setAttribute("role","group");panel.setAttribute("aria-label","Confirm operation");
      panel.append(node("strong","Confirm change"));
      text(panel,message,"small");
      let settled=false;
      function finish(yes:boolean){
        if(settled)return;settled=true;
        panel.remove();pendingConfirm=undefined;resolve(yes);
      }
      const cancel=button("Cancel",()=>finish(false));
      const allow=button("Confirm change",()=>finish(true),"danger");
      actions(panel,cancel,allow);
      main.prepend(panel);pendingConfirm={cancel:()=>finish(false)};
      allow.focus();
    });
  }
  function item(parent:HTMLElement,title:string,details:string):HTMLElement{
    const box=node("section",undefined,"item");
    box.append(node("div",title,"item-name"));if(details)text(box,details,"meta");
    parent.append(box);return box;
  }
  function statusMessage():string {
    if(!client.configuration().paired)return "Pair a gateway to begin";
    if(localApproval==="required")return "Firefox pairing approval required";
    if(opened&&localApproval==="unknown")return "Firefox pairing approval not verified";
    if(status.connection==="connected")return "Editor connected";
    if(status.connection==="unpaired")return "Gateway paired · editor not connected";
    if(status.reason?.includes("BINDING_MISMATCH"))return "This editor needs a Workspace link";
    if(status.reason?.includes("INCOMPATIBLE_VERSION"))return "Gateway configuration needs updating";
    if(status.connection==="blocked")return "Connection needs attention";
    if(status.connection==="connecting")return "Connecting editor";
    if(status.reason==="LOCAL_STOPPED")return "Local admissions stopped. Previously dispatched effects may still complete.";
    return "Not connected";
  }
  async function loadList(path:string,signal:AbortSignal):Promise<Row[]> {
    let result=asRow(await client.request("GET",path,undefined,{signal}));
    const resultRevision=result.revision;const items=arr(result.items),seen=new Set<string>();
    while(typeof result.cursor==="string"&&result.cursor.length){
      if(seen.has(result.cursor)||items.length>=2000)throw new Error("List changed or exceeded the safe page limit.");
      seen.add(result.cursor);
      result=asRow(await client.request("GET",path+"?cursor="+encodeURIComponent(result.cursor),undefined,{signal}));
      if(result.revision!==resultRevision)throw new Error("Registry changed during pagination. Refresh the view.");
      items.push(...arr(result.items));
    }
    return items;
  }
  function setting<T>(fn:()=>Promise<T>,fallback:T):Promise<T>{
    return fn().catch(()=>fallback);
  }
  function stopApprovalWatch():void{
    if(approvalTimer!==undefined)clearTimeout(approvalTimer);
    approvalTimer=undefined;approvalAbort?.abort();approvalAbort=undefined;
  }
  function watchApprovals():void{
    if(!opened||destroyed||selected!=="Agents"||doc.visibilityState==="hidden"||
      !lastRefreshSucceeded||!current||localApproval!=="approved"||approvalTimer!==undefined||approvalAbort)return;
    if(!sameScope(current.scope,client.configuration())||operatorGate(current.state,client.configuration().paired)!=="READY")return;
    const pending=current.approvals.filter(a=>a.state==="pending"&&count(a.expiresAt)>Date.now()).length;
    const delay=approvalPollingDelay(pending,Date.now()-approvalStarted,approvalFailures,
      current.approvalError==="RATE_LIMITED"||current.approvalError==="QUOTA_EXCEEDED"?300000:0);
    if(delay===null)return;
    approvalTimer=setTimeout(()=>{
      approvalTimer=undefined;
      if(busy){watchApprovals();return;}
      const snapshot=current,serial=requestSerial,scope={...client.configuration()};
      const controller=new AbortController();approvalAbort=controller;
      const active=()=>opened&&!destroyed&&selected==="Agents"&&doc.visibilityState!=="hidden"&&
        current===snapshot&&requestSerial===serial&&!!snapshot&&sameScope(snapshot.scope,scope)&&
        sameScope(client.configuration(),scope)&&!controller.signal.aborted;
      void (async()=>{
        if(!snapshot||!active())return;
        try{
          const approvals=await loadList(ADMIN+"/approvals",controller.signal);
          if(!active())return;
          const changed=JSON.stringify(snapshot.approvals)!==JSON.stringify(approvals)||!!snapshot.approvalError;
          snapshot.approvals=approvals;snapshot.approvalError=undefined;approvalFailures=0;
          if(!busy&&(changed||approvals.some(a=>a.state==="pending"&&count(a.expiresAt)<=Date.now())))render();
        }catch(e){
          if(!active())return;
          snapshot.approvals=[];snapshot.approvalError=codeOf(e)||"APPROVAL_LIST_UNAVAILABLE";approvalFailures++;
          if(!busy)render();
        }
      })().finally(()=>{
        if(approvalAbort===controller){approvalAbort=undefined;watchApprovals();}
      });
    },delay);
    (approvalTimer as unknown as {unref?:()=>void}).unref?.();
  }
  async function refresh():Promise<void> {
    if(destroyed||!opened)return;
    if(doc.visibilityState==="hidden"&&options.synthetic!==true)return;
    invalidateScope();lastRefreshSucceeded=false;stopApprovalWatch();
    pendingConfirm?.cancel();abort?.abort();const serial=++requestSerial;
    const signal=(abort=new AbortController()).signal,scope={...client.configuration()};
    const active=()=>serial===requestSerial&&opened&&!destroyed&&!signal.aborted&&sameScope(client.configuration(),scope);
    refreshButton.disabled=true;
    if(selected!=="Settings"&&selected!=="Recovery"){
      for(const [tab,b] of tabButtons)b.setAttribute("aria-selected",String(tab===selected));
      main.replaceChildren(node("p",current?"Refreshing verified Gateway authority…":"Loading your Workspace…","hint"));
    }
    if(!current)feedback("Loading connection…");
    try{
      if(!scope.paired){
        if(!active())return;
        current=undefined;if(selected!=="Recovery")selected="Settings";render();
        lastRefreshSucceeded=true;feedback("Pair your gateway to continue.");
        return;
      }
      const wasAwaitingApproval=localApproval!=="approved";
      if(client.localPairingStatus){
        const approval=await setting(async()=>await client.localPairingStatus!()?"approved" as const:"required" as const,"unknown" as const);
        if(!active())return;
        localApproval=approval;
      }
      if(!active())return;
      if(status.connection==="unpaired")status={connection:"offline"};
      if(localApproval!=="approved"&&selected!=="Recovery")selected="Settings";
      else if(wasAwaitingApproval&&setupOpened){selected="Home";setupOpened=false;}
      let state=asRow(await client.request("GET",ADMIN+"/state",undefined,{signal}));
      if(!active())return;
      let legacy=await setting(()=>client.request("GET",ADMIN+"/legacy",undefined,{signal}).then(asRow),
        {previewError:"LEGACY_PREVIEW_UNAVAILABLE"});
      if(!active())return;
      // User-approved legacy retirement is automatic once pairing and the
      // deployed v2 cleanup contract are verified. It never blocks v2 setup.
      if(legacy.previewError)legacyRetirementError="Legacy inventory unavailable; v2 setup remains enabled.";
      else if(localApproval==="approved"&&count(legacy.legacyWorkspaces)+count(legacy.legacyConnectors)>0){
        if(!active())return;
        if(await retireLegacy(legacy,scope)){
          if(!active())return;
          // The write may have committed before its HTTP response. Canonical
          // readback, not optimistic UI state, establishes successful deletion.
          state=asRow(await client.request("GET",ADMIN+"/state",undefined,{signal}));
          if(!active())return;
          legacy=await setting(()=>client.request("GET",ADMIN+"/legacy",undefined,{signal}).then(asRow),
            {previewError:"LEGACY_PREVIEW_UNAVAILABLE"});
          if(!active())return;
          if(count(legacy.legacyWorkspaces)+count(legacy.legacyConnectors)>0)
            legacyRetirementError="Old configuration remains; refresh to retry cleanup.";
        }
      }else legacyRetirementError=undefined;
      if(!active())return;
      let pendingError:string|undefined;
      const [workspaces,connectors,identity,pending]=await Promise.all([
        loadList(ADMIN+"/workspaces",signal),
        asRow(state.rollout).developmentContractV2Enabled===true?
          loadList(ADMIN+"/connectors",signal):Promise.resolve([]),
        setting(()=>client.currentIdentity(),undefined),
        localApproval==="approved"?(client.transitionReceipts?.list()??Promise.resolve([]))
          .catch(e=>{pendingError=codeOf(e)||"RECEIPT_INSPECTION_FAILED";return [];}):Promise.resolve([]),
      ]);
      if(!active())return;
      let activityError:string|undefined,approvalError:string|undefined,grantError:string|undefined;
      const [approvals,activityPage,grants]=await Promise.all([
        (selected==="Agents"||selected==="Home")&&operatorGate(state,true)==="READY"?
          loadList(ADMIN+"/approvals",signal).catch(e=>{approvalError=codeOf(e)||"APPROVAL_LIST_UNAVAILABLE";return [];}):Promise.resolve([]),
        (selected==="Activity"||selected==="Recovery")?
          client.request("GET",ADMIN+"/activity",undefined,{signal}).then(asRow).catch(e=>{activityError=codeOf(e)||"ACTIVITY_UNAVAILABLE";return {} as Row;}):Promise.resolve({} as Row),
        selected==="Agents"?loadList(ADMIN+"/grants",signal).catch(e=>{grantError=codeOf(e)||"GRANT_LIST_UNAVAILABLE";return [];}):Promise.resolve([]),
      ]);
      if(!active())return;
      if(Array.isArray(activityPage.items)&&!activityError){
        observedActivity={scope,at:Date.now(),rows:arr(activityPage.items).slice(0,1000).map(e=>({workspaceId:e.workspaceId,operationId:e.operationId,phase:e.phase,tool:e.tool,epoch:e.epoch,bindingRevision:e.bindingRevision,timestamp:e.timestamp,resolved:!!e.resolution}))};
      }
      current={scope,state,workspaces,connectors,legacy,identity,pending,pendingError,approvals,approvalError,grants,grantError,activity:arr(activityPage.items),
        activityRevision:Number.isSafeInteger(activityPage.revision)?Number(activityPage.revision):undefined,
        activityCursor:str(activityPage.cursor)||undefined,activityError};
      lastRefreshSucceeded=true;render();
      approvalStarted=Date.now();approvalFailures=approvalError?1:0;watchApprovals();
      feedback(localApproval!=="approved"?"Approve this gateway in Firefox Setup to continue.":pendingError?"Transition receipt inspection failed ("+pendingError+"). Linking remains blocked.":legacyRetirementError??"Up to date.",!!(pendingError||legacyRetirementError));
    }catch(e){
      if(!active())return;
      // Never retain actionable remote state after an unsuccessful refresh.
      // Settings/diagnostics remain available without a gateway snapshot.
      current=undefined;render();
      feedback(errorOf(e),true);
    }finally{
      if(serial===requestSerial){refreshButton.disabled=false;if(!sameScope(client.configuration(),scope)){invalidateScope();render();}}
    }
  }
  async function execute(control:HTMLElement,work:()=>Promise<void|boolean>,refreshAfter=true):Promise<void>{
    if(busy||destroyed||!opened||!main.contains(control))return;
    const serial=requestSerial,config={...client.configuration()},view=selected;
    actionCurrent=()=>opened&&!destroyed&&selected===view&&requestSerial===serial&&main.contains(control)&&
      sameScope(client.configuration(),config);
    busy=true;for(const b of main.querySelectorAll("button"))if(!b.disabled){b.disabled=true;b.dataset.busyDisabled="true";}
    try{
      const outcome=await work();
      if(outcome===false){feedback("Cancelled.");return;}
      if(opened&&!destroyed){
        if(refreshAfter){
          await refresh();
          if(lastRefreshSucceeded&&localApproval==="approved"&&!current?.pendingError)feedback("Completed.");
        }else feedback("Completed.");
      }
    }catch(e){
      if(e instanceof OperatorInputError){feedback(e.message,true);return;}
      // A remote mutation can commit before a response fails. Re-read current
      // authoritative state, then retain the real error without inventing
      // a successful action or replaying an uncertain write.
      if(opened&&!destroyed&&refreshAfter)await refresh().catch(()=>{});
      const code=codeOf(e);feedback(code?code+": "+errorOf(e):errorOf(e),true);
    }finally{actionCurrent=undefined;busy=false;for(const b of main.querySelectorAll<HTMLButtonElement>("button[data-busy-disabled]")){b.disabled=false;delete b.dataset.busyDisabled;}}
  }
  function assertActionCurrent(remote=false):void{
    if(!actionCurrent?.())throw new OperatorInputError("The operator view changed. No new action was submitted.");
    if(remote&&(!current||!lastRefreshSucceeded||localApproval!=="approved"||!client.configuration().paired||
      !sameScope(current.scope,client.configuration())||doc.visibilityState==="hidden"))
      throw new OperatorInputError("Refresh verified Gateway authority before submitting this action.");
  }
  function remoteMutation(method:string,path:string,body?:unknown,options?:{signal?:AbortSignal;idempotencyKey?:string}):Promise<unknown>{
    assertActionCurrent(true);
    return client.request(method,path,body,options);
  }
  async function ensureLocalApproval():Promise<void>{
    if(client.localPairingStatus&&!await client.localPairingStatus())
      throw new Error("Firefox gateway approval required. Open Settings → Open Firefox pairing setup.");
  }
  async function pendingTransition(w:Row,action:string,args:Row):Promise<void>{
    assertActionCurrent(true);
    if(current?.pendingError)throw new OperatorInputError("Transition receipts are unavailable. Inspect Recovery before mutating a Binding.");
    if(action==="rebind"&&current?.pending.some(p=>p.action==="rebind"&&p.workspaceId!==w.id))
      throw new OperatorInputError("An earlier editor link is unresolved. Inspect Recovery before reusing this editor.");
    await ensureLocalApproval();
    const id=str(w.id),receipts=client.transitionReceipts;
    if(!id)throw new Error("Workspace identity unavailable.");
    const previous=(await receipts?.list()??[]).find(x=>x.workspaceId===id);
    if(previous)throw new Error("An earlier Workspace change is unresolved. Open Recovery before retrying.");
    const live=asRow(await client.request("GET",ADMIN+"/workspaces/"+encodeURIComponent(id)));
    if(live.revision!==w.revision)throw new Error("Workspace changed. Refresh before making changes.");
    const connector=current?.connectors.find(a=>a.id===live.connectorId);
    const request:WorkspaceTransitionReceipt={workspaceId:id,action,key:crypto.randomUUID()};
    assertActionCurrent(true);
    await receipts?.retain(request);
    try{assertActionCurrent(true);}catch(e){await receipts?.retire(request.key);throw e;}
    const body={expectedRevision:live.revision,
      ...(connector?{expectedConnectorRevision:connector.revision}:{}),...args};
    try{
      const result=asRow(await remoteMutation("POST",
        ADMIN+"/workspaces/"+encodeURIComponent(id)+"/"+action,body,
        {idempotencyKey:request.key}));
      if(result.id!==id)throw new Error("Response did not identify the modified Workspace.");
    }catch(e){
      if(["STALE_REVISION","APPROVAL_REQUIRED","SCOPE_DENIED","BINDING_MISMATCH","TAB_BUSY",
          "INVALID_INPUT","CONFLICT","TRANSITION_BLOCKED"].includes(codeOf(e))){
        await receipts?.retire(request.key);throw e;
      }
      try{
        const verified=asRow(await client.request("GET",ADMIN+"/receipts/"+request.key));
        if(asRow(verified.result).id!==id)throw new Error("Receipt mismatch.");
      }catch{
        throw new Error("Workspace change outcome is unknown. Do not retry; use Recovery to inspect the original operation.");
      }
    }
    await receipts?.retire(request.key);
  }
  async function bindEditor(w:Row,replace:boolean,resume=false):Promise<void|boolean>{
    await ensureLocalApproval();
    if(!client.bindingProof)throw new Error("Editor identity proof is unavailable.");
    const probe=client.probe?asRow(await client.probe()):undefined;
    if(probe&&probe.ready!==true)throw new Error("Open this generator in Edit mode first.");
    const initial=await client.currentIdentity(),shown=current?.identity;
    if(!shown||initial.generatorId!==shown.generatorId||initial.draftId!==shown.draftId||
      initial.browserInstallationId!==shown.browserInstallationId)
      throw new OperatorInputError("The editor changed since this view was loaded. Refresh before linking.");
    const installation=initial.browserInstallationId??client.configuration().browserInstallationId;
    if(!installation)throw new Error("Browser installation identity unavailable.");
    const binding={...initial,browserInstallationId:installation};
    const latest=await client.currentIdentity();
    if(latest.generatorId!==initial.generatorId||latest.draftId!==initial.draftId||
      latest.browserInstallationId!==initial.browserInstallationId)
      throw new Error("Editor changed during binding; retry after refreshing.");
    const dirty=replace&&!verifiedClean(w);
    if(dirty&&!exactEditor(w,initial)) {
      // The operator may replace the Binding only after a visible confirmation.
      // No implicit Save or old-draft write is performed.
      if(!await confirmOperator("Replace Binding of "+str(w.label)+" ("+str(w.id)+") · Connector "+str(w.connectorId)+
        " from "+exactNative(asRow(w.binding))+" to "+exactNative(asRow(binding))+
        "? The previous native draft remains unchanged; Grants may be revoked."))
        return false;
      const confirmed=await client.currentIdentity();
      if(confirmed.generatorId!==initial.generatorId||confirmed.draftId!==initial.draftId||
         confirmed.browserInstallationId!==initial.browserInstallationId)
        throw new Error("The editor changed while confirming. Refresh before binding.");
    }
    assertActionCurrent(true);
    const proof=asRow(await client.bindingProof(w,binding));
    if(!/^[a-f0-9]{64}$/.test(str(proof.proof)))
      throw new Error("Native editor did not return a valid binding proof.");
    await pendingTransition(w,"rebind",
      {binding,bindingProof:proof.proof,acknowledgeDirty:dirty});
    // The transition is committed before trying to connect. A failed attach
    // does not claim the binding failed or replay the mutation.
    if(client.attach&&actionCurrent?.()){
      const updated=asRow(await client.request("GET",ADMIN+"/workspaces/"+encodeURIComponent(str(w.id))));
      if(!updated.connectorId||current?.state.paused===true)return;
      if(updated.paused===true&&!resume)return;
      try{await connect(updated,resume);}catch(e){
        throw Object.assign(new Error("Workspace linked, but editor connection failed: "+errorOf(e)),{code:codeOf(e)});
      }
    }
  }
  /** Recovery revokes credentials and pauses Registry execution. A failed
   * resume response is never blindly retried; canonical state is reread.
   */
  async function resumeGateway():Promise<void>{
    const live=asRow(await client.request("GET",ADMIN+"/state"));
    if(live.paused!==true)return;
    if(!Number.isSafeInteger(live.policyRevision))
      throw new Error("Gateway policy revision unavailable; refresh before resuming.");
    try{
      await remoteMutation("POST",ADMIN+"/pause",
        {expectedRevision:live.policyRevision,paused:false});
    }catch(e){
      const after=asRow(await client.request("GET",ADMIN+"/state"));
      if(after.paused!==false)throw e;
    }
  }
  /** Secret never enters DOM/diagnostics. Gateway recovery is deliberately
   * distinct from the old-operation Recovery panel.
   */
  function exactGatewayOrigin(origin:string):string{
    try{
      const url=new URL(origin.trim());
      if(url.protocol!=="https:"||url.username||url.password||url.pathname!=="/"||url.search||url.hash)throw new Error();
      return url.origin;
    }catch{throw new OperatorInputError("Enter an HTTPS gateway origin without credentials, path, query or fragment.");}
  }
  async function recoverGateway(origin:string):Promise<void|boolean>{
    if(!client.promptSecret||!client.recover)
      throw new Error("Credential recovery is unavailable in this extension.");
    if(!origin.trim())
      throw new OperatorInputError("Enter the HTTPS gateway origin before recovery.");
    const canonical=exactGatewayOrigin(origin);
    const serial=requestSerial;
    const active=()=>opened&&!destroyed&&selected==="Settings"&&requestSerial===serial;
    if(!await confirmOperator("Recover credentials for "+canonical+"? This revokes previous Grants and leases and pauses Workspaces."))return false;
    if(!active()||!actionCurrent?.())return false;
    const secret=await client.promptSecret("recovery");
    if(secret===null||!active()||!actionCurrent?.())return false;
    try{await client.recover(canonical,secret);}
    catch(e){
      if(codeOf(e)==="AUTH_REQUIRED")
        throw new OperatorInputError("Recovery secret rejected. Set or rotate RECOVERY_SECRET in Cloudflare, deploy it, then enter that secret here.");
      if(codeOf(e)==="RECOVERY_CONSUMED")
        throw new OperatorInputError("This recovery secret has already been used. Rotate RECOVERY_SECRET in Cloudflare and deploy a fresh value.");
      throw e;
    }
    recoveredHere=true;
    selected="Settings";
  }
  async function connect(w:Row,resume=false):Promise<void>{
    await ensureLocalApproval();
    if(!client.attach)throw new Error("Editor connection is unavailable.");
    const path=ADMIN+"/workspaces/"+encodeURIComponent(str(w.id));
    let live=asRow(await client.request("GET",path));
    if(live.id!==w.id)throw new Error("Workspace changed.");
    if(!exactEditor(live,await client.currentIdentity()))
      throw new Error("This Workspace belongs to a different editor. Use Link current editor.");
    if(current?.state.paused===true)
      throw new Error("All Workspaces are paused. Resume them from Settings first.");
    if(!live.connectorId)throw new Error("Assign a Connector to this Workspace before connecting.");
    if(live.paused===true){
      if(!resume)throw new Error("Use Resume and connect to resume this Workspace.");
      const before=live;
      let failure:unknown;
      try{await remoteMutation("PATCH",path,{expectedRevision:before.revision,paused:false});}
      catch(error){failure=error;}
      live=asRow(await client.request("GET",path));
      if(live.id!==before.id||live.paused!==false||
         live.connectorId!==before.connectorId||live.bindingGeneration!==before.bindingGeneration||
         live.assignmentGeneration!==before.assignmentGeneration||
         !exactEditor(live,await client.currentIdentity()))
        throw failure??new Error("Workspace resumption or exact Binding could not be verified.");
    }
    assertActionCurrent(true);
    try{await client.attach(live);}catch(e){
      if(codeOf(e)==="TAB_BUSY"&&actionCurrent?.()){selected="Recovery";}
      throw e;
    }
  }
  async function stopLocal():Promise<void>{
    if(!client.pauseLocal)return;
    await client.pauseLocal();
    status={connection:"paused",workspace:status.workspace,reason:"LOCAL_STOPPED"};
    subtitle.textContent="Local admissions stopped. Previously dispatched effects may still complete.";
  }
  function renderEmpty(message:string):void{
    main.replaceChildren();
    const box=section(main,"Connection unavailable","card error");
    text(box,message);
    actions(box,button("Settings",()=>navigate("Settings")),button("Retry",()=>{void refresh();},"primary"));
    if(client.pauseLocal)actions(box,actionButton("Stop this tab",stopLocal,"danger",false));
  }
  function headline(title:string,subtitleText:string):void{
    const top=node("div",undefined,"section-head");
    const h=node("div");h.append(node("h2",title));if(subtitleText)text(h,subtitleText,"lead");
    top.append(h);main.append(top);
  }
  function permissionEditor(parent:HTMLElement,label:string,initial:unknown):()=>string[]{
    const d=node("details",undefined,"advanced");d.append(node("summary",label));parent.append(d);
    const profile=node("p",undefined,"small muted");parent.insertBefore(profile,d);
    const valid=Array.isArray(initial)&&initial.every(v=>v2Permissions.some(p=>p===v));
    if(!valid)text(d,"Current permissions are unknown. Select the intended policy explicitly before saving.","hint");
    const values=new Map<string,HTMLInputElement>();
    for(const permission of v2Permissions){
      const field=node("label",undefined,"confirm-risk"),check=node("input");
      check.type="checkbox";check.checked=valid&&(initial as unknown[]).includes(permission);
      check.setAttribute("aria-label",label+" "+permission);field.append(check,node("span",permission));
      d.append(field);values.set(permission,check);
    }
    const updateProfile=()=>{
      const missing=developmentProfilePermissions.filter(p=>!values.get(p)?.checked);
      profile.textContent=label+": "+(missing.length?"Restricted profile (missing "+missing.join(", ")+")":"Development profile selected; browser qualification and Grant consent still required.");
    };
    for(const check of values.values())check.addEventListener("change",updateProfile);
    parent.insertBefore(button("Select Development profile",()=>{
      if(busy)return;
      for(const p of developmentProfilePermissions)values.get(p)!.checked=true;
      updateProfile();
    }),d);
    updateProfile();
    text(d,"Preview execution, public fetch, POST and Save are separate opt-ins. Permission policy and Grant consent are separate. Existing Grants never gain new permissions automatically.","small muted");
    return ()=>[...values].filter(([,v])=>v.checked).map(([p])=>p);
  }
  function createWorkspace(parent:HTMLElement,initialName=""):void{
    const form=node("form",undefined,"inline-form");
    const name=field("Workspace name",initialName);name.input.maxLength=80;name.input.required=true;
    const policy=node("div");const permissions=permissionEditor(policy,"Workspace permissions",v2DefaultPermissions);
    const submit=async()=>{
      if(!name.input.value.trim())throw new Error("Enter a Workspace name.");
      const result=asRow(await remoteMutation("POST",ADMIN+"/workspaces",
        {contractVersion:2,label:name.input.value.trim(),permissions:permissions()}));
      if(!str(result.id))throw new Error("Workspace creation outcome is unverified. Refresh before retrying.");
      chosenWorkspaceId=str(result.id);
    };
    const create=actionButton("Create Workspace",submit,"primary");
    form.append(name.label,create,policy);
    form.addEventListener("submit",e=>{e.preventDefault();if(e.isTrusted||options.synthetic===true)void execute(create,submit);});
    parent.append(form);
  }
  function createConnector(parent:HTMLElement,initialName=""):void{
    const form=node("form",undefined,"inline-form");
    const name=field("Connector name",initialName);name.input.maxLength=80;name.input.required=true;
    const policy=node("div");const permissions=permissionEditor(policy,"Connector permission ceiling",v2DefaultPermissions);
    const submit=async()=>{
      if(!name.input.value.trim())throw new Error("Enter a Connector name.");
      const state=asRow(await client.request("GET",ADMIN+"/state"));
      const result=asRow(await remoteMutation("POST",ADMIN+"/connectors",
        {expectedRevision:state.revision,label:name.input.value.trim(),permissionCeiling:permissions()}));
      if(!str(result.id))throw new Error("Connector creation outcome is unverified. Refresh before retrying.");
      chosenConnectorId=str(result.id);
    };
    const create=actionButton("Create Connector",submit,"primary");
    form.append(name.label,create,policy);form.addEventListener("submit",e=>{e.preventDefault();if(e.isTrusted||options.synthetic===true)void execute(create,submit);});
    parent.append(form);
  }
  function navigate(target:Tab):void{
    stopApprovalWatch();pendingConfirm?.cancel();selected=target;
    if(target==="Agents"||target==="Activity")void refresh();else render();
  }
  /** Ordinary operator path: one current project, one Connector, one link.
   * No legacy workspace/agent controls or background polling in this view.
   * Every step commits independently and refreshes canonical Registry state.
   */
  function renderHome(s:Snapshot):void{
    headline("Connect this editor",s.identity?str(s.identity.slug)+" · "+exactNative(asRow(s.identity)):"Open a Perchance generator in Edit mode");
    const gate=operatorGate(s.state,true);
    if(gate==="DEPLOY_V2"){renderGate();return;}
    if(gate==="CONFIGURE_V2")text(main,
      "Workspace configuration is available; MCP execution is disabled on the Worker.","small muted");
    if(s.state.paused===true){
      const paused=section(main,"Gateway paused","card warning");
      text(paused,"If you just recovered, approve the new pairing in Firefox extension Preferences, then resume gateway execution before connecting an editor.","hint");
      actions(paused,actionButton("Resume gateway",resumeGateway,"primary"));
    }
    const ws=s.workspaces.filter(isV2),cs=s.connectors.filter(isV2);
    const matched=ws.filter(w=>exactEditor(w,s.identity));
    const active=ws.find(w=>w.id===chosenWorkspaceId)??(matched.length===1?matched[0]:ws.length===1?ws[0]:undefined);
    const connector=cs.find(c=>c.id===chosenConnectorId)??
      (active?.connectorId?cs.find(c=>c.id===active.connectorId):undefined)??
      (cs.length===1?cs[0]:undefined);
    const selectedW=str(active?.id),selectedC=str(connector?.id);
    const layout=node("div",undefined,"setup-stack");main.append(layout);
    const w=section(layout,"1 · Workspace","card setup-card");
    if(!ws.length){
      text(w,"Create a Workspace for this generator.","hint");
      createWorkspace(w,s.identity?.slug??"");
    }else{
      if(ws.length>1){
        const picker=select("Workspace",[{value:"",label:"Select Workspace"},
          ...ws.map(w=>({value:str(w.id),label:str(w.label)}))]);
        picker.input.value=selectedW;
        picker.input.addEventListener("change",()=>{
          chosenWorkspaceId=picker.input.value;chosenConnectorId="";render();
        });
        w.append(picker.label);
      }else text(w,str(active?.label),"item-name");
      actions(w,button("Manage Workspaces",()=>navigate("Workspaces"),"subtle"));
    }
    const c=section(layout,"2 · Connector","card setup-card");
    if(!cs.length){
      text(c,"Create a Connector for your MCP client.","hint");
      createConnector(c,"ChatGPT");
    }else{
      if(cs.length>1){
        const picker=select("Connector",[{value:"",label:"Select Connector"},
          ...cs.map(c=>({value:str(c.id),label:str(c.label)}))]);
        picker.input.value=selectedC;
        picker.input.addEventListener("change",()=>{chosenConnectorId=picker.input.value;render();});
        c.append(picker.label);
      }else text(c,str(connector?.label),"item-name");
      actions(c,button("Manage Connectors",()=>navigate("Agents"),"subtle"));
    }
    const link=section(layout,"3 · Editor","card setup-card");
    if(!active)text(link,ws.length>1?
      "Select the Workspace to connect.":"Create a Workspace to continue.","hint");
    else if(!connector)text(link,cs.length>1?
      "Select the Connector to authorize.":"Create a Connector to continue.","hint");
    else if(!active.connectorId){
      text(link,"Assign "+str(active.label)+" to "+str(connector.label)+".","hint");
      actions(link,actionButton("Assign Connector",async()=>{
        await pendingTransition(active,"assign",{
          connectorId:connector.id,expectedDestinationConnectorRevision:connector.revision});
      },"primary"));
    }else if(active.connectorId!==connector.id){
      text(link,"This Workspace already belongs to another Connector. Change it in Workspaces.","hint");
      actions(link,button("Manage Workspace",()=>navigate("Workspaces")));
    }else if(active.transition||s.pendingError||s.pending.some(p=>p.workspaceId===active.id)){
      text(link,"An original transition is unresolved. Inspect Recovery before changing this editor.","hint");
      actions(link,button("Inspect Recovery",()=>navigate("Recovery")));
    }else if(gate==="CONFIGURE_V2"){
      text(link,"MCP execution is disabled. Linking resumes after the Worker enables v2 execution.","hint");
    }else if(s.state.paused===true){
      text(link,"Gateway paused after recovery. Resume gateway before linking this editor.","hint");
      actions(link,actionButton("Resume gateway",resumeGateway,"primary"));
    }else if(active.paused===true){
      text(link,"This Workspace is paused. Resume only this Workspace and connect the intended editor.","hint");
      if(s.identity&&exactEditor(active,s.identity))
        actions(link,actionButton("Resume and connect",async()=>connect(active,true),"primary"));
      else if(s.identity)
        actions(link,actionButton("Resume and link editor",async()=>bindEditor(active,!!active.binding,true),"primary"));
      else text(link,"Open the intended generator in Edit mode first.","hint");
    }else if(!s.identity){
      text(link,"Open a generator in Edit mode, then refresh.","hint");
    }else if(!exactEditor(active,s.identity)){
      text(link,active.binding?
        "This Workspace belongs to another editor. Linking here replaces its Binding.":
        "Link the current editor; no Save is performed.","hint");
      actions(link,actionButton(active.binding?"Replace editor link":"Link this editor",
        async()=>bindEditor(active,!!active.binding),"primary"));
    }else if(status.connection!=="connected"||status.workspace!==active.id){
      text(link,statusMessage(),"hint");
      actions(link,actionButton("Connect editor",async()=>connect(active),"primary"));
    }else text(link,"Connected to "+str(s.identity.slug),"connected-line");
    const ready=!!active&&!!connector&&active.connectorId===connector.id&&
      exactEditor(active,s.identity)&&!active.paused&&s.state.paused!==true&&
      !connector.suspended&&status.connection==="connected"&&status.workspace===active.id;
    const use=section(layout,"4 · MCP connection","card setup-card");
    if(ready&&connector){
      const endpoint=connectorEndpoint(connector);
      if(!endpoint){
        text(use,"The gateway returned an invalid Connector URL. Refresh; do not copy a guessed address.","hint");
      }else{
        text(use,"Paste this URL into your MCP client.","hint");
        const display=node("code",endpoint,"endpoint");use.append(display);
        actions(use,actionButton("Copy MCP URL",async()=>client.copy(endpoint),"primary",false),
          button("Review approvals",()=>navigate("Agents")));
      }
      const dp=asRow(active.developmentProfile),caps=asRow(active.capabilities);
      if(Object.keys(dp).length){
        const effective=Array.isArray(active.effectivePermissions)?active.effectivePermissions as string[]:[];
        const missing=Array.isArray(dp.missingPermissions)?dp.missingPermissions as string[]:[];
        text(use,"Effective permissions: "+(effective.length?effective.join(", "):"None"),"small muted");
        text(use,dp.ready===true?"Development profile: Ready (verified capabilities)":
          dp.permitted===false?"Restricted profile (missing "+missing.join(", ")+") · not full-development ready":
          "Development profile permitted · capture: "+formatAvailability(asRow(caps.capture).availability)+
          ", compute: "+formatAvailability(asRow(caps.compute).availability),"small muted");
      }
    }else text(use,"Link and connect this editor before using the Connector URL.","hint");
    if(legacyRetirementError)text(main,legacyRetirementError,"small muted");

  }
  /** The table owns only local presentation state. Filtering, sorting, paging
   * and row expansion never fetch or mutate Gateway state. */
  function compactTable(name:string,rows:Row[],renderRow:(row:Row,label:HTMLElement,scope:HTMLElement,
    primary:HTMLElement,detail:HTMLElement)=>void):void{
    const state=tableState.get(name)??{query:"",descending:false,page:0,size:50,expanded:new Set<string>()};
    tableState.set(name,state);
    const controls=node("div",undefined,"table-controls"),filter=field("Filter "+name,state.query);
    const size=select(name+" page size",[10,25,50].map(n=>({value:String(n),label:String(n)})));
    size.input.value=String(state.size);
    const result=node("span",undefined,"small muted");result.setAttribute("role","status");result.setAttribute("aria-live","polite");
    controls.append(filter.label,size.label,result);main.append(controls);
    const table=node("table",undefined,"compact-table");table.setAttribute("aria-label",name);
    const head=node("thead"),heading=node("tr"),first=node("th");first.scope="col";
    const sort=button("Name",()=>{state.descending=!state.descending;state.page=0;draw();},"subtle");
    first.append(sort);heading.append(first);
    for(const name of ["Identity and state","Actions"]){const th=node("th",name);th.scope="col";heading.append(th);}
    head.append(heading);table.append(head);const body=node("tbody");table.append(body);main.append(table);
    const paging=node("div",undefined,"table-paging");
    const prev=button("Previous page",()=>{state.page=Math.max(0,state.page-1);draw();});
    const next=button("Next page",()=>{state.page++;draw();});
    paging.append(prev,next);main.append(paging);
    function draw(){
      pendingConfirm?.cancel();
      const q=state.query.trim().toLocaleLowerCase();
      const visible=rows.filter(r=>[str(r.label),str(r.id),str(asRow(r.binding).slug),
        str(asRow(r.binding).generatorId),str(r.connectorId),str(r.endpoint)].join(" ").toLocaleLowerCase().includes(q))
        .sort((a,b)=>(str(a.label).localeCompare(str(b.label))||str(a.id).localeCompare(str(b.id)))*(state.descending?-1:1));
      const pages=Math.max(1,Math.ceil(visible.length/state.size));state.page=Math.min(state.page,pages-1);
      first.setAttribute("aria-sort",state.descending?"descending":"ascending");
      result.textContent=visible.length+" of "+rows.length+" · Page "+(state.page+1)+"/"+pages;
      prev.disabled=state.page===0;next.disabled=state.page>=pages-1;
      body.replaceChildren();
      if(!visible.length){const tr=node("tr"),td=node("td","No matching "+name.toLowerCase()+".");td.colSpan=3;tr.append(td);body.append(tr);return;}
      for(const row of visible.slice(state.page*state.size,(state.page+1)*state.size)){
        const id=str(row.id),tr=node("tr"),label=node("td",undefined,"compact-label"),scope=node("td"),
          primary=node("td",undefined,"compact-actions");
        const more=node("tr"),detail=node("td");detail.colSpan=3;more.append(detail);
        more.hidden=!state.expanded.has(id);detail.id="details-"+name.toLowerCase()+"-"+encodeURIComponent(id);
        const toggle=button("More",()=>{
          pendingConfirm?.cancel();
          if(more.hidden)state.expanded.add(id);else state.expanded.delete(id);
          more.hidden=!state.expanded.has(id);toggle.setAttribute("aria-expanded",String(!more.hidden));
        },"subtle");
        toggle.setAttribute("aria-label","Manage "+str(row.label));toggle.setAttribute("aria-controls",detail.id);
        toggle.setAttribute("aria-expanded",String(!more.hidden));
        label.className="compact-label";scope.className="compact-scope";primary.className="compact-actions";
        detail.className="compact-detail";more.className="compact-expanded";
        tr.append(label,scope,primary);body.append(tr,more);
        renderRow(row,label,scope,primary,detail);primary.append(toggle);
      }
    }
    filter.input.addEventListener("input",()=>{state.query=filter.input.value;state.page=0;draw();});
    size.input.addEventListener("change",()=>{state.size=Number(size.input.value);state.page=0;draw();});
    draw();
  }
  function renderWorkspaces(s:Snapshot):void{
    headline("Workspaces","Each Workspace is one generator project. Connectors grant agents access to selected Workspaces.");
    if(operatorGate(s.state,true)==="DEPLOY_V2"){
      renderGate();return;
    }
    const ws=s.workspaces.filter(isV2),connectors=s.connectors.filter(isV2);
    if(ws.length){
      const create=node("details",undefined,"workspace-create");
      create.append(node("summary","Add a Workspace"));
      createWorkspace(create);
      main.append(create);
    }else createWorkspace(main);
    if(!s.identity)text(main,
      "Open a generator in Edit mode before linking a Workspace to it.","small muted");
    if(!ws.length){main.append(node("p","No Workspaces yet. Create one above.","empty"));return;}
    compactTable("Workspaces",ws,(w,label,scope,primary,detail)=>{
      const connector=connectors.find(c=>c.id===w.connectorId),hasBinding=!!w.binding;
      const b=asRow(w.binding),connected=hasBinding&&exactEditor(w,s.identity)&&status.connection==="connected"&&status.workspace===w.id;
      label.append(node("strong",str(w.label)));label.title=str(w.label)+" · "+str(w.id);
      const box=detail;
      text(scope,hasBinding?str(b.slug)+" · draft "+JSON.stringify(str(b.draftId)):"No editor linked","compact-meta");
      scope.title=hasBinding?exactNative(b):"No editor linked";
      if(connector)text(scope,"Connector: "+str(connector.label),"compact-meta");
      text(box,"Workspace "+str(w.id)+(hasBinding?" · "+exactNative(b):" · Unbound"),"small muted");
      const pill=node("span",connected?"Connected":w.paused?"Paused":"Not connected",
        "pill"+(connected?" success":""));label.append(pill);
      if(w.transition||s.pendingError||s.pending.some(p=>p.workspaceId===w.id)){
        text(box,"An original transition is unresolved. No new Binding action may start.","small muted");
        primary.append(button("Inspect Recovery",()=>navigate("Recovery")));return;
      }
      const mainActions=node("div",undefined,"row-actions");primary.append(mainActions);
      const matches=exactEditor(w,s.identity);
      if(s.identity && operatorGate(s.state,true)==="READY"&&!matches){
        const resume=w.paused===true&&!!w.connectorId&&s.state.paused!==true;
        mainActions.append(actionButton(resume?"Resume and link editor":hasBinding?"Link a different editor":"Link this editor",
          async()=>bindEditor(w,hasBinding,resume),"primary"));
      }else if(s.identity && operatorGate(s.state,true)==="CONFIGURE_V2")
        text(box,"Editor linking waits for Worker v2 execution.","small muted");
      if(matches&&w.connectorId&&!connected&&s.state.paused!==true)
        mainActions.append(actionButton(w.paused?"Resume and connect":"Connect",async()=>connect(w,w.paused===true),"primary"));
      const options=connectors.filter(c=>!c.suspended);
      if(!w.connectorId&&options.length){
        const chosen=select("Connect to",options.map(a=>({value:str(a.id),label:str(a.label)})));
        const row=node("div",undefined,"inline-form");row.append(chosen.label,actionButton("Assign",async()=>{
          const target=options.find(a=>a.id===chosen.input.value);
          if(!target)throw new Error("Select a Connector.");
          const dirty=hasBinding&&!verifiedClean(w);
          if(dirty&&!await confirmOperator("Assign "+str(w.label)+" ("+str(w.id)+") · "+exactNative(b)+" to "+str(target.label)+" ("+str(target.id)+")? Preserve the previous native draft."))return false;
          if(chosen.input.value!==target.id)return false;
          await pendingTransition(w,"assign",
            {connectorId:target.id,expectedDestinationConnectorRevision:target.revision,acknowledgeDirty:dirty});
        }));box.append(row);
      }else if(connector)text(box,"Connector: "+str(connector.label)+" ("+str(connector.id)+")","meta");
      else if(!options.length)actions(box,button("Create a Connector",()=>navigate("Agents")));
      const details=node("details",undefined,"advanced");details.append(node("summary","Manage Workspace"));
      text(details,"SourceRevision: "+revisionText(w.sourceRevision),"small muted");
      text(details,"PreviewRevision: "+revisionText(w.previewRevision),"small muted");
      text(details,"SavedRevision: "+revisionText(w.savedRevision),"small muted");
      text(details,"Native draft: "+(!hasBinding?"Unbound":verifiedClean(w)?"Clean (observed)":"Dirty or unknown"),"small muted");
      const observed=observedActivity&&sameScope(observedActivity.scope,s.scope)?observedActivity:undefined;
      const scoped=hasBinding&&Number.isSafeInteger(w.epoch)&&Number.isSafeInteger(w.bindingRevision)?observed?.rows.filter(e=>e.workspaceId===w.id&&e.epoch===w.epoch&&e.bindingRevision===w.bindingRevision):undefined;
      const last=scoped?.slice().sort((a,b)=>count(b.timestamp)-count(a.timestamp))[0];
      text(details,last&&observed?"Last result (observed "+new Date(observed.at).toLocaleString()+"): "+str(last.phase)+" · "+str(last.tool):"Last result: UNKNOWN (inspect Activity)","small muted");
      text(details,"In-flight/Hold: "+(str(w.inFlightOperation)||"UNKNOWN — inspect Recovery"),"small muted");
      if(Array.isArray(w.effectivePermissions))
        text(details,"Effective permissions: "+((w.effectivePermissions as string[]).join(", ")||"None ("+(str(w.readinessReason)||"unassigned")+")"),"small muted");
      const dp=asRow(w.developmentProfile),caps=asRow(w.capabilities);
      if(Object.keys(caps).length){
        const missing=Array.isArray(dp.missingPermissions)?dp.missingPermissions as string[]:[];
        text(details,"Development profile: "+(dp.ready===true?"Ready":
          dp.permitted===false?"Restricted (missing "+missing.join(", ")+")":
          "Permitted · "+formatAvailability(str(dp.reason)||"UNQUALIFIED")),"small muted");
        text(details,"Capabilities: "+capabilityLabels.map(([k,n])=>n+": "+formatAvailability(asRow(caps[k]).availability)).join(" · "),"small muted");
      }
      const permissions=permissionEditor(details,"Workspace permissions",w.permissions);
      actions(details,actionButton("Save Workspace permissions",async()=>{
        const selected=permissions();
        if(!await confirmOperator("Set Workspace "+str(w.id)+" permissions to "+(selected.join(", ")||"none")+"? Existing Grant ceilings remain unchanged."))return false;
        if(JSON.stringify(selected)!==JSON.stringify(permissions()))return false;
        await remoteMutation("PATCH",ADMIN+"/workspaces/"+encodeURIComponent(str(w.id)),{expectedRevision:w.revision,permissions:selected});
      }));
      actions(details,actionButton(w.paused?"Resume":"Pause",async()=>{
        await remoteMutation("PATCH",ADMIN+"/workspaces/"+encodeURIComponent(str(w.id)),
          {expectedRevision:w.revision,paused:!w.paused});
      }));
      if(hasBinding)actions(details,actionButton("Detach editor",async()=>{
        if(!await confirmOperator("Detach the editor? Existing drafts stay unchanged and Grants may be revoked."))
          return false;
        await pendingTransition(w,"detach",{acknowledgeDirty:true});
      },"danger"));
      if(w.connectorId&&options.some(c=>c.id!==w.connectorId)){
        const candidates=options.filter(c=>c.id!==w.connectorId);
        const chosen=select("Destination Connector",candidates.map(c=>({value:str(c.id),label:str(c.label)})));
        details.append(chosen.label);
        actions(details,actionButton("Transfer",async()=>{
          const target=candidates.find(c=>c.id===chosen.input.value);
          if(!target)throw new OperatorInputError("Select the destination Connector.");
          if(!await confirmOperator("Transfer "+str(w.label)+" ("+str(w.id)+") from "+str(connector?.label)+" ("+str(w.connectorId)+") to "+str(target.label)+" ("+str(target.id)+") and preserve "+exactNative(b)+"?"))return false;
          if(chosen.input.value!==target.id)return false;
          await pendingTransition(w,"transfer",{connectorId:target.id,expectedDestinationConnectorRevision:target.revision,acknowledgeDirty:hasBinding&&!verifiedClean(w)});
        }));
        chosen.input.addEventListener("change",()=>pendingConfirm?.cancel());
      }
      if(w.connectorId)actions(details,actionButton("Unassign Connector",async()=>{
        if(!await confirmOperator("Revoke this Workspace assignment?"))return false;
        await pendingTransition(w,"unassign",{acknowledgeDirty:true});
      }));
      if(hasBinding||w.connectorId)text(details,
        "To delete this Workspace, first detach its editor and unassign its Connector.","small muted");
      if(!hasBinding&&!w.connectorId&&!w.transition)actions(details,actionButton("Delete Workspace",async()=>{
        if(!await confirmOperator("Delete the empty Workspace "+str(w.label)+"?"))return false;
        await remoteMutation("POST",ADMIN+"/workspaces/"+encodeURIComponent(str(w.id))+"/delete",
          {expectedRevision:w.revision,confirm:"DELETE_WORKSPACE"});
      },"danger"));
      box.append(details);
    });
  }
  function renderGate():void {
    const box=section(main,"Gateway needs the current v2 configuration","card error");
    text(box,"Workspace creation is disabled by the deployed Worker settings, not Firefox pairing. Check Settings; do not pair again.");
    actions(box,button("View connection settings",()=>navigate("Settings"),"primary"));
  }
  function connectorEndpoint(c:Row):string|undefined{
    const id=str(c.id);
    if(!/^[A-Za-z0-9_-]+$/.test(id))return;
    const endpoint=client.configuration().origin.replace(/\/$/,"")+"/mcp/"+encodeURIComponent(id);
    if(str(c.endpoint)!==endpoint)return;
    try{if(new URL(endpoint).protocol!=="https:")return;}catch{return;}
    return endpoint;
  }
  function renderConnectors(s:Snapshot):void{
    headline("Connectors","Give each MCP client its own Connector URL. OAuth approval is not proof that the MCP client discovered tools; the editor connection and client handshake are separate.");
    if(operatorGate(s.state,true)==="DEPLOY_V2"){renderGate();return;}
    if(operatorGate(s.state,true)==="CONFIGURE_V2")text(main,
      "Create Connectors now. OAuth execution is disabled on the Worker.","small muted");
    const requests=s.approvals.filter(a=>a.state==="pending");
    {
      const box=section(main,"Pending approvals","card emphasis");
      if(s.approvalError)text(box,"Approval list unavailable. Refresh to verify requests ("+s.approvalError+").","hint");
      else if(!requests.length)text(box,"No pending requests. Start authorization in your MCP client.","small muted");
      for(const a of requests){
        const connector=s.connectors.find(c=>c.id===a.agentId);
        const endpoint=connector&&connectorEndpoint(connector);
        const exact=a.kind==="oauth"&&!!connector&&connector.contractVersion===2&&!!endpoint&&
          a.audience===endpoint&&typeof a.digest==="string"&&
          /^[a-f0-9]{64}$/.test(a.digest)&&!!str(a.clientId)&&!!str(a.redirectUri)&&!!str(a.code)&&!!str(a.id)&&
          Array.isArray(a.permissionSnapshot)&&a.permissionSnapshot.every(p=>v2Permissions.some(v=>v===p))&&
          Array.isArray(a.scope)&&a.scope.every(p=>typeof p==="string")&&Number.isSafeInteger(a.revision)&&count(a.expiresAt)>Date.now();
        const card=item(box,"Request "+str(a.code),str(connector?.label)+" · "+str(a.clientId));
        text(card,"Audience: "+str(a.audience)+" · Connector: "+str(a.agentId),"small muted");
        text(card,"Redirect: "+str(a.redirectUri),"small muted");
        text(card,"OAuth scopes: "+(Array.isArray(a.scope)?a.scope.join(", "):"Unknown"),"small muted");
        text(card,"Expiry: "+(count(a.expiresAt)?new Date(count(a.expiresAt)).toISOString():"Unknown")+" · Digest: "+str(a.digest),"small muted");
        text(card,"Permissions: "+(Array.isArray(a.permissionSnapshot)?(a.permissionSnapshot as string[]).join(", ")+" ("+profileSummary(a.permissionSnapshot)+")":"Unknown"),"small muted");
        if(!exact){text(card,count(a.expiresAt)<=Date.now()?"Request expired. Restart authorization.":"The request cannot be verified. Restart authorization.","small");continue;}
        const decide=async(decision:"approve"|"deny")=>{
          if(count(a.expiresAt)<=Date.now()||!current?.approvals.includes(a)||current.approvalError)
            throw new OperatorInputError("Authorization request expired or changed. Refresh before deciding.");
          await remoteMutation("POST",ADMIN+"/approvals/"+encodeURIComponent(str(a.id))+"/decision",
            {expectedRevision:a.revision,digest:a.digest,decision});
        };
        actions(card,actionButton("Approve exact request",()=>decide("approve"),"primary"),
          actionButton("Deny",()=>decide("deny"),"danger"));
      }
    }
    createConnector(main);
    const connectors=s.connectors.filter(isV2);
    if(!connectors.length)main.append(node("p","No Connectors. Create one above, then assign a Workspace.","empty"));
    compactTable("Connectors",connectors,(c,label,scope,primary,box)=>{
      const assignments=s.workspaces.filter(w=>w.connectorId===c.id);
      label.append(node("strong",str(c.label)));label.title=str(c.label)+" · "+str(c.id);
      text(scope,assignments.length+" Workspaces · "+(c.suspended?"Suspended":"Enabled"),"compact-meta");
      text(box,"Connector "+str(c.id),"small muted");
      const url=connectorEndpoint(c);
      if(!assignments.some(w=>w.binding&&w.paused!==true)||s.state.paused===true)
        text(box,"No active editor Binding is available for this Connector. Link a Workspace before connecting your MCP client.","hint");
      if(!url)text(box,"Connector endpoint cannot be verified. Refresh before copying.","hint");
      if(url)primary.append(actionButton("Copy MCP URL",async()=>client.copy(url),"primary",false));
      actions(box,
        actionButton(c.suspended?"Resume":"Suspend",async()=>{
          await remoteMutation("PATCH",ADMIN+"/connectors/"+encodeURIComponent(str(c.id)),
            {expectedRevision:c.revision,suspended:!c.suspended});
        }));
      if(assignments.length)text(box,"Access: "+assignments.map(w=>str(w.label)).join(", "),"meta");
      text(box,"Ceiling: "+profileSummary(c.permissionCeiling),"small muted");
      const details=node("details",undefined,"advanced");details.append(node("summary","Manage Connector"));
      const permissions=permissionEditor(details,"Connector permission ceiling",c.permissionCeiling);
      actions(details,actionButton("Save Connector ceiling",async()=>{
        const selected=permissions();
        if(!await confirmOperator("Set Connector "+str(c.id)+" ceiling to "+(selected.join(", ")||"none")+"? Existing Grants cannot gain permissions; a new OAuth approval is required."))return false;
        if(JSON.stringify(selected)!==JSON.stringify(permissions()))return false;
        await remoteMutation("PATCH",ADMIN+"/connectors/"+encodeURIComponent(str(c.id)),{expectedRevision:c.revision,permissionCeiling:selected});
      }));
      const rename=field("Name",str(c.label)),row=node("div",undefined,"inline-form");
      row.append(rename.label,actionButton("Rename",async()=>{
        if(!rename.input.value.trim())throw new Error("Name required.");
        await remoteMutation("PATCH",ADMIN+"/connectors/"+encodeURIComponent(str(c.id)),
          {expectedRevision:c.revision,label:rename.input.value.trim()});
      }));details.append(row);
      if(assignments.length)text(details,
        "Unassign all Workspaces before deleting this Connector.","small muted");
      if(!assignments.length)actions(details,actionButton("Delete Connector",async()=>{
        if(!await confirmOperator("Delete Connector "+str(c.label)+" and revoke its Grants?"))return false;
        await remoteMutation("POST",ADMIN+"/connectors/"+encodeURIComponent(str(c.id))+"/delete",
          {expectedRevision:c.revision,confirm:"DELETE_CONNECTOR"});
      },"danger"));
      box.append(details);
    });
    renderGrants(s);
  }
  function renderGrants(s:Snapshot):void{
    const box=section(main,"Grants");
    if(s.grantError){text(box,"Grant history is temporarily unavailable ("+s.grantError+").","hint");return;}
    if(!s.grants.length){text(box,"No Grants.","small muted");return;}
    for(const g of s.grants){
      const permanent=g.contractVersion===2&&g.expiresAt===null;
      const state=g.state==="revoked"?"Revoked — no further authorization":
        g.credentialStatus==="SUPERSEDED"?"Authorization ended with the previous credential epoch":
        g.credentialStatus==="UNVERIFIED"?"Authorization unavailable — credential epoch cannot be verified":str(g.state);
      const current=g.state==="active"&&g.credentialStatus===undefined;
      const card=item(box,str(g.clientId)||str(g.id),"Connector "+str(g.agentId)+" · "+state+(permanent&&current?" · Until explicitly revoked":""));
      if(str(g.audience))text(card,"Audience: "+str(g.audience),"small muted");
      text(card,"Grant "+str(g.id)+" · "+(Array.isArray(g.permissions)?g.permissions.join(", "):"Permissions unavailable"),"small muted");
      if(current&&Array.isArray(g.permissions)){
        const connector=s.connectors.find(c=>c.id===g.agentId);
        const missingProfile=missingDev(g.permissions);
        const ceiling=Array.isArray(connector?.permissionCeiling)?connector!.permissionCeiling as string[]:[];
        const ceilingExpand=ceiling.filter(p=>!(g.permissions as string[]).includes(p));
        if(missingProfile.length||ceilingExpand.length){
          const parts:string[]=[];
          if(missingProfile.length)parts.push("Missing Development permissions: "+missingProfile.join(", "));
          if(ceilingExpand.length)parts.push("Connector ceiling adds: "+ceilingExpand.join(", "));
          text(card,parts.join(" · ")+". Existing Grants never expand automatically. Reauthorize: revoke this Grant and reconnect OAuth in your MCP client.","small muted");
        }
      }
      if(!current||!str(g.id)||!Number.isSafeInteger(g.revision))continue;
      actions(card,actionButton("Revoke Grant",async()=>{
        if(!await confirmOperator("Revoke Grant "+str(g.id)+" for "+str(g.clientId)+"? Reauthorization is required."))return false;
        assertActionCurrent(true);
        const key=crypto.randomUUID();let uncertain:unknown;
        try{await remoteMutation("POST",ADMIN+"/grants/"+encodeURIComponent(str(g.id))+"/revoke",
          {expectedRevision:g.revision},{idempotencyKey:key});}catch(e){uncertain=e;}
        const latest=await loadList(ADMIN+"/grants",new AbortController().signal).catch(()=>{throw new Error("Grant revocation unverified. Inspect request "+key+" before retrying.");});
        if(!latest.some(x=>x.id===g.id&&x.state==="revoked"))throw uncertain??new Error("Grant revocation unverified. Inspect request "+key+" before retrying.");
      },"danger"));
    }
  }
  function renderLocalArtifacts(parent:HTMLElement,active:()=>boolean):void{
    if(!client.localArtifacts)return;
    const panel=section(parent,"Local file attachments");
    text(panel,"Private files remain local; downloading does not publish a URL.","small muted");
    const rows=node("div");panel.append(rows);
    actions(panel,actionButton("List local attachments",async()=>{
      const entries=await client.localArtifacts!();
      if(!active()||!main.contains(panel))return false;
      rows.replaceChildren();
      if(!entries.length)text(rows,"No retained attachments.","small muted");
      for(const e of entries){
        const box=item(rows,e.name,e.workspaceId+" · "+e.bytes+" bytes");
        if(client.downloadArtifact)actions(box,actionButton("Download file",async()=>{
          if(!active()||!rows.contains(box)||!await confirmOperator("Download private attachment "+e.name+" for Workspace "+e.workspaceId+"?"))return false;
          if(!active()||!rows.contains(box))return false;
          await client.downloadArtifact!(e.id);
        },"",false));
      }
    },"",false));
  }
  function renderActivity(s:Snapshot):void{
    headline("Activity","Recent agent operations. Open Recovery for uncertain effects.");
    const panel=section(main,"Operation history"),rows=node("div");
    panel.append(rows);
    const active=()=>opened&&!destroyed&&selected==="Activity"&&main.contains(panel)&&current===s&&sameScope(s.scope,client.configuration());
    const entries=[...s.activity];let cursor=s.activityCursor;
    const addRows=(page:Row[])=>{
      for(const e of page){
        const b=item(rows,str(e.tool)||"Operation",str(e.phase)+" · "+str(e.workspaceId));
        if(e.operationId)text(b,"Operation "+str(e.operationId),"meta");
        if(e.errorCode)text(b,"Error: "+str(e.errorCode),"meta");
        if(e.timestamp&&count(e.timestamp))text(b,new Date(count(e.timestamp)).toLocaleString(),"small muted");
      }
    };
    if(s.activityError)text(rows,"Operation history unavailable ("+s.activityError+").","small muted");
    else if(!entries.length)text(rows,"No recorded operations yet.","small muted");
    addRows(entries);
    const next=actionButton("Load next page",async()=>{
      if(!cursor||!active())return false;
      const page=asRow(await client.request("GET",ADMIN+"/activity?cursor="+encodeURIComponent(cursor)));
      if(!active())return false;
      if(s.activityRevision===undefined||page.revision!==s.activityRevision)
        throw new OperatorInputError("Activity changed during pagination. Refresh before continuing.");
      const batch=arr(page.items);
      entries.push(...batch);addRows(batch);
      cursor=str(page.cursor)||undefined;
      if(!cursor)next.remove();
    },"",false);
    if(cursor)actions(panel,next);
    actions(panel,actionButton("Export displayed operation activity",async()=>{
      if(!active())return false;
      client.download("perch-mcp-activity.json",JSON.stringify({schemaVersion:1,items:entries.map(e=>({
        operationId:str(e.operationId),workspaceId:str(e.workspaceId),tool:str(e.tool),phase:str(e.phase),
        errorCode:str(e.errorCode),timestamp:count(e.timestamp),durationMs:count(e.durationMs),
      }))},null,2),"application/json");
    },"",false));
    renderLocalArtifacts(main,active);
  }
  /** Retained local records remain accessible without a Gateway snapshot.
   * The selected scope and exact inspection token are the only inputs to
   * historical acknowledgement. A detached view cannot publish or mutate.
   */
  function renderRetainedRecovery():void{
    const panel=section(main,"Retained local evidence");
    if(!client.localRecoveryScopes||!client.inspectLocalRecovery){
      text(panel,"Retained local inspection is unavailable in this editor.","small muted");return;
    }
    const scope={...client.configuration()};
    const active=()=>opened&&!destroyed&&selected==="Recovery"&&main.contains(panel)&&
      sameScope(client.configuration(),scope);
    const listBox=node("div");panel.append(listBox);
    actions(panel,actionButton("List retained local scopes",async()=>{
      const scopes=await client.localRecoveryScopes!();
      if(!active())return false;
      listBox.replaceChildren();
      if(!scopes.length){text(listBox,"No retained local recovery scopes on this installation.");return;}
      const picker=select("Retained Binding and Epoch",scopes.map(s=>({
        value:s.id,label:s.workspaceId+" · Assignment "+s.assignmentGeneration+
          " · Binding "+s.bindingGeneration+" · Epoch "+s.epoch
      })));
      const evidence=node("div");
      listBox.append(picker.label,evidence);
      let generation=0;
      picker.input.addEventListener("change",()=>{
        ++generation;pendingConfirm?.cancel();evidence.replaceChildren();
      });
      async function inspect():Promise<void|boolean>{
        const id=picker.input.value,request=++generation;
        const valid=()=>active()&&listBox.contains(picker.input)&&
          request===generation&&picker.input.value===id;
        evidence.replaceChildren();
        const result=await client.inspectLocalRecovery!(id);
        if(!valid())return false;
        if(result.scope.id!==id)throw new Error("Retained recovery scope mismatch.");
        const selectedScope=result.scope;
        text(evidence,"Native identity digest "+selectedScope.nativeIdentityDigest,"small muted");
        text(evidence,result.revision?"Verified source revision "+result.revision:
          result.sourceError??"Verified source readback unavailable.","small muted");
        if(client.exportLocalRecovery)actions(evidence,actionButton("Export selected local evidence",async()=>{
          if(!valid()||!await confirmOperator("Download private evidence for Workspace "+
            selectedScope.workspaceId+" · Assignment "+selectedScope.assignmentGeneration+
            " · Binding "+selectedScope.bindingGeneration+" · Epoch "+selectedScope.epoch+"?"))return false;
          if(!valid())return false;
          const data=await client.exportLocalRecovery!(id);
          if(!valid())return false;
          client.download("perch-local-recovery.json",data,"application/json");
        },"",false));
        const describe=(value:string|null|undefined)=>value===null?"verified absent":value??"unknown";
        for(const row of result.records){
          const record=item(evidence,row.kind+" · "+row.state,row.id);
          if(row.reason)text(record,row.reason,"small");
          if(row.gatewayOperationId)text(record,"Gateway Operation "+row.gatewayOperationId,"small muted");
          if(row.expectedDigest!==undefined||row.observedDigest!==undefined)
            text(record,"Expected pointer digest "+describe(row.expectedDigest)+
              " · observed "+describe(row.observedDigest),"small muted");
          if(row.paths.length){
            const details=node("details");details.append(node("summary","File digest evidence"));
            for(const path of row.paths)text(details,path.path+" · expected "+
              describe(path.expectedDigest)+" · observed "+describe(path.observedDigest),"small");
            record.append(details);
          }
          const token=row.acknowledgement;
          if(token&&client.resolveRetainedLocalHold)actions(record,actionButton("Review local Hold",async()=>{
            if(!valid()||!await confirmOperator("Acknowledge exact Hold "+row.id+" in Workspace "+
              selectedScope.workspaceId+" · Assignment "+selectedScope.assignmentGeneration+
              " · Binding "+selectedScope.bindingGeneration+" · Epoch "+selectedScope.epoch+
              " after inspecting the verified evidence? No effect will be repeated."))return false;
            if(!valid())return false;
            await client.resolveRetainedLocalHold!(id,row.id,token,
              "Operator reviewed the exact retained local Hold and current readback.");
            if(valid())await inspect();
          },"",false));
        }
        if(!result.records.length)text(evidence,"No pending local Hold or staged publication in this scope.","small muted");
        if(client.listCheckpoints){
          const box=section(evidence,"Checkpoints");
          try{
            const entries=await client.listCheckpoints(id);
            if(!valid())return false;
            if(!entries.length)text(box,"No checkpoints in this Epoch.","small muted");
            for(const entry of entries){
              const checkpoint=item(box,entry.label||entry.id,new Date(entry.createdAt).toLocaleString()+
                " · revision "+entry.revision+" · "+(entry.pinned?"Pinned":"Rotating retention"));
              if(client.exportCheckpoint)actions(checkpoint,actionButton("Export checkpoint",async()=>{
                if(!valid())return false;
                const data=await client.exportCheckpoint!(id,entry.id);
                if(!valid())return false;
                client.download("perch-checkpoint.json",data,"application/json");
              },"",false));
              if(client.previewSourceRestore&&client.exportCheckpoint&&client.restoreSourceBackup)actions(checkpoint,actionButton("Inspect checkpoint restore",async()=>{
                const live=current,w=live?.workspaces.find(w=>w.id===selectedScope.workspaceId&&isV2(w));
                const eligible=()=>valid()&&current===live&&!!w&&status.connection==="connected"&&status.workspace===w.id&&
                  localApproval==="approved"&&live?.state.paused!==true&&w.paused!==true&&
                  w.assignmentGeneration===selectedScope.assignmentGeneration&&w.bindingGeneration===selectedScope.bindingGeneration&&
                  exactEditor(w,live?.identity);
                if(!eligible())throw new OperatorInputError("Restore requires the authorized current Binding for this checkpoint.");
                const archive:unknown=JSON.parse(await client.exportCheckpoint!(id,entry.id));
                if(!eligible())return false;
                const intent=await client.previewSourceRestore!(archive,"exact-binding");
                if(!eligible()||!await confirmOperator("Restore "+intent.fileCount+" files from checkpoint "+entry.id+
                  " in Workspace "+selectedScope.workspaceId+" at current revision "+intent.expectedRevision+
                  " · archive "+intent.archiveSha256+"? No native Save is performed."))return false;
                if(!eligible())return false;
                await client.restoreSourceBackup!(archive,intent);
                if(valid())await inspect();
              },"",false));
              if(client.setCheckpointPinned)actions(checkpoint,actionButton(entry.pinned?"Unpin checkpoint":"Pin checkpoint",async()=>{
                if(!valid())return false;
                await client.setCheckpointPinned!(id,entry.id,!entry.pinned);
                if(valid())await inspect();
              },"",false));
            }
          }catch(e){if(valid())text(box,"Checkpoint inspection failed ("+(codeOf(e)||"LOCAL_SCOPE_UNAVAILABLE")+").","small");}
        }
      }
      actions(listBox,actionButton("Inspect retained scope",inspect,"",false));
    },"",false));
  }
  function renderRecovery():void{
    headline("Recovery","Inspect and resolve the original operation without repeating its effect.");
    renderRetainedRecovery();
    if(client.pauseLocal)actions(main,actionButton("Stop this tab",stopLocal,"danger",false));
    if(!client.configuration().paired||localApproval!=="approved"||!current){
      text(main,"Gateway status is unavailable. Local evidence can be inspected independently; remote changes are disabled.","small muted");return;
    }
    if(current?.pendingError){text(main,"Transition receipts could not be inspected ("+current.pendingError+"). No pending operation is assumed absent.","small");}
    const pending=current?.pending??[];
    if(pending.length){
      const box=section(main,"Unresolved Workspace transitions","card warning");
      text(box,"Only a verified original receipt can retire a pending transition. Missing receipts must remain held.","small muted");
      for(const p of pending){
        const itemBox=item(box,p.action+" · "+p.workspaceId,"Original request: "+p.key);
        if(client.transitionReceipts)actions(itemBox,actionButton("Verify original receipt",async()=>{
          assertActionCurrent(true);
          const receipt=asRow(await client.request("GET",ADMIN+"/receipts/"+encodeURIComponent(p.key)));
          assertActionCurrent(true);
          if(asRow(receipt.result).id!==p.workspaceId)
            throw new Error("Original transition receipt is absent or mismatched. Preserve the hold.");
          await client.transitionReceipts!.retire(p.key);
        }));
      }
    }
    const s=current;
    if(!s)return;
    if(count(s.legacy.blockedWorkspaces)){
      const warning=section(main,"Old configuration is still held","card warning");
      text(warning,count(s.legacy.blockedWorkspaces)+
        " previous Workspaces contain unresolved operations. Inspect each original operation below; configuration deletion remains blocked until reconciliation.");
    }
    const workspaces=s.workspaces;
    if(!workspaces.length){
      text(main,"No current Workspaces exist. Retained local evidence remains available above.","small muted");
      return;
    }
    for(const w of workspaces){
      const id=str(w.id);if(!id)continue;
      const box=item(main,str(w.label)||"Workspace",isV2(w)?"Current v2 Workspace":"Previous Workspace");
      if(!isV2(w))text(box,
        "This extension cannot read retired standalone local files. For an old operation, the operator must verify the current native generator source; acknowledging uncertainty does not recover or delete old local files.","small muted");
      text(box,"For private local evidence, select its exact retained Binding and Epoch above, or use offline extension options.","small muted");
      const fingerprint=recoveryFingerprint(s.scope,w);
      const cached=recoveryDetails.get(id),inspected=cached?.fingerprint===fingerprint?cached:undefined;
      actions(box,actionButton("Inspect operations",async()=>{
        assertActionCurrent(true);
        const remote=asRow(await client.request("GET",
          ADMIN+"/workspaces/"+encodeURIComponent(id)+"/recovery"));
        assertActionCurrent(true);
        let local:Row|undefined,localError:string|undefined;
        if(client.localRecovery){
          try{local=asRow(await client.localRecovery(id));}
          catch(e){localError=codeOf(e)||"LOCAL_SCOPE_UNAVAILABLE";}
        }
        assertActionCurrent(true);
        recoveryDetails.set(id,{fingerprint,remote,local,localError});
      }));
      if(!inspected){text(box,"No recovery status inspected in this session.","small muted");continue;}
      const status=str(inspected.remote.action)||"UNKNOWN";
      const meanings:Record<string,string>={
        RECONNECT:"No Gateway operation blocks connection.",
        WAIT_FOR_STORAGE:"Storage preparation is pending; no action was replayed.",
        WAIT_FOR_TERMINAL:"An original operation is still settling. Refresh its status.",
        RECONCILE:"An original operation has an uncertain effect. Inspect it before acknowledging.",
      };
      text(box,status+" · "+(meanings[status]??"Inspect the operations below."),"small");
      const lease=asRow(inspected.remote.activeLease);
      if(count(lease.expiresAt)>Date.now())
        text(box,"Another editor holds the lease until "+new Date(count(lease.expiresAt)).toLocaleString(),"small muted");
      const blockers=arr(inspected.remote.blockingOperations);
      for(const op of blockers){
        const itemBox=item(box,str(op.tool)||"Operation",
          "Status: "+str(op.phase)+" · ID: "+str(op.operationId));
        const details=node("details",undefined,"advanced");
        details.append(node("summary","Operation identity"));
        text(details,"Epoch "+count(op.epoch)+" · Binding "+count(op.bindingRevision),"small muted");
        itemBox.append(details);
        if(op.resolvable===true&&client.reconcileOperation){
          text(itemBox,"Verify the actual draft and provider outcome. Recording uncertainty does not assert success or replay Save.","small muted");
          const evidence=field("Inspection evidence");
          evidence.input.maxLength=512;itemBox.append(evidence.label);
          const ack=node("label",undefined,"field");
          const check=node("input");check.type="checkbox";
          ack.append(check,node("span","I inspected the actual result and accept that its effect remains uncertain."));
          itemBox.append(ack);
          actions(itemBox,actionButton("Record resolution",async()=>{
            const note=evidence.input.value.trim();
            if(!check.checked||!note)
              throw new Error("Inspection evidence and acknowledgement are required.");
            if(!await confirmOperator("Record resolution for the original operation? This cannot undo a native effect."))
              return false;
            assertActionCurrent(true);
            if(!check.checked||evidence.input.value.trim()!==note)throw new OperatorInputError("Inspection evidence changed. Confirm again.");
            await client.reconcileOperation!({workspaceId:id,operationId:str(op.operationId),
              epoch:count(op.epoch),bindingRevision:count(op.bindingRevision),
              tool:str(op.tool),phase:str(op.phase),operatorEvidence:note});
            recoveryDetails.delete(id);
          },"primary"));
        }else{
          text(itemBox,op.resolvable===false?
            "The operation is still settling, or cannot be inspected by this editor. Do not retry it.":
            "No verified resolution interface is available. Preserve the hold.","small muted");
        }
      }
      const local=inspected.local,holds=arr(local?.holds);
      if(inspected.localError)text(box,"Local journal unavailable ("+inspected.localError+"). No local data was changed.","small muted");
      for(const hold of holds){
        const itemBox=item(box,str(hold.kind)+" · "+str(hold.state),
          "Local journal: "+str(hold.id));
        text(itemBox,"Inspect affected files before acknowledging; this does not reapply writes.","small muted");
        if(isV2(w))text(itemBox,"Use the exact retained Assignment, Binding and Epoch above to resolve this Hold.","small muted");
        else if(client.resolveLocalHold&&str(local?.revision)&&!str(local?.sourceError)){
          actions(itemBox,actionButton("Acknowledge inspected files",async()=>{
            if(!await confirmOperator("Have you inspected the native files for this exact journal?"))
              return false;
            assertActionCurrent(true);
            await client.resolveLocalHold!(id,str(hold.id),str(local!.revision),
              "Operator inspected the exact native files before local journal resolution at "+new Date().toISOString());
            recoveryDetails.delete(id);
          }));
        }
      }
      if(!blockers.length&&!holds.length)
        text(box,status==="WAIT_FOR_STORAGE"||inspected.remote.blockingOperationsKnown===false||inspected.localError||str(local?.sourceError)?
          "Blocking operations are not fully known. Preserve unresolved effects.":"No blocking operation was returned for this Workspace.","small muted");
      if(status==="RECONNECT"&&client.attach&&exactEditor(w,s.identity)){
        actions(box,actionButton("Connect this editor",async()=>connect(w),"primary"));
      }
    }
  }
  /** Local maintenance stays available on outage. Programmatic publication
   * is enabled only for the observed connected v2 Binding; the controller
   * independently checks the exact lease, revision and live write authority.
   */
  function renderLocalMaintenance():void{
    const panel=section(main,"Local files and recovery");
    const config={...client.configuration()};
    const active=()=>opened&&!destroyed&&selected==="Settings"&&main.contains(panel)&&
      sameScope(client.configuration(),config);
    const connected=()=>{
      const s=current;
      const w=s?.workspaces.find(w=>w.id===status.workspace&&isV2(w));
      return active()&&!!s&&!!w&&localApproval==="approved"&&status.connection==="connected"&&
        w.paused!==true&&s.state.paused!==true&&exactEditor(w,s.identity);
    };
    const writer=()=>{
      if(!connected())throw new OperatorInputError("Reconnect the exact current Workspace before publishing files.");
      const s=current!,id=s.identity!,w=s.workspaces.find(w=>w.id===status.workspace)!;
      const fingerprint=JSON.stringify([config.origin,config.browserInstallationId,w.id,w.revision,
        w.bindingGeneration,w.assignmentGeneration,id.generatorId,id.draftId,id.browserInstallationId]);
      return {description:"Workspace "+str(w.id)+" · Generator "+id.generatorId+
        " · Draft "+JSON.stringify(id.draftId),valid:()=>connected()&&current===s&&
        fingerprint===JSON.stringify([client.configuration().origin,client.configuration().browserInstallationId,
          w.id,w.revision,w.bindingGeneration,w.assignmentGeneration,id.generatorId,id.draftId,id.browserInstallationId])&&
        status.workspace===w.id};
    };
    actions(panel,actionButton("Export settings",async()=>{
      if(!active())return false;
      client.download("perch-mcp-settings.json",exportSafeSettings(client.configuration(),options.version),"application/json");
    },"",false));
    if(client.importSettings){
      const input=field("Settings file","","file");input.input.accept=".json";
      panel.append(input.label);
      input.input.addEventListener("change",()=>pendingConfirm?.cancel());
      actions(panel,actionButton("Review settings import",async()=>{
        const file=input.input.files?.[0];
        if(!file||file.size>16384)throw new OperatorInputError("Choose a settings file within the 16 KiB input budget.");
        const imported=asRow(JSON.parse(await file.text()));
        if(imported.schemaVersion!==1||typeof imported.gatewayOrigin!=="string")throw new OperatorInputError("Unsupported settings format.");
        const origin=exactGatewayOrigin(imported.gatewayOrigin);
        if(!active()||input.input.files?.[0]!==file||!await confirmOperator("Import gateway origin "+origin+
          "? Local pairing credentials will be removed. Existing Grants must be revoked separately; pairing and explicit rebinding are required."))return false;
        if(!active()||input.input.files?.[0]!==file)return false;
        await client.importSettings!({schemaVersion:1,gatewayOrigin:origin});
        current=undefined;recoveryDetails.clear();localApproval=client.localPairingStatus?"unknown":"approved";
        status={connection:"unpaired"};originDraft=origin;
      }));
    }
    if(config.paired&&client.disconnect)actions(panel,actionButton("Disconnect this installation locally",async()=>{
      if(!active()||!await confirmOperator("Remove local pairing credentials? The gateway and its Grants remain; revoke existing Grants separately."))return false;
      if(!active())return false;
      await client.disconnect!();
      current=undefined;recoveryDetails.clear();localApproval=client.localPairingStatus?"unknown":"approved";
      status={connection:"unpaired"};
    },"danger"));
    if(client.sourceBackup)actions(panel,actionButton("Export source backup separately",async()=>{
      if(!active()||!await confirmOperator("Download the current native source backup? Keep the private source archive local."))return false;
      if(!active())return false;
      const data=await client.sourceBackup!();
      if(!active())return false;
      client.download("perch-mcp-source-backup.json",JSON.stringify(data,null,2),"application/json");
    },"",false));
    if(client.exportNativeManifestEvidence)actions(panel,actionButton('Export invalid native manifest',async()=>{
      if(!active()||!await confirmOperator('Download the invalid manifest from the current owned editor? Keep the evidence private.'))return false;
      if(!active())return false;
      const evidence=await client.exportNativeManifestEvidence!();
      if(!active())return false;
      client.download('perch-mcp-native-manifest-evidence.json',JSON.stringify(evidence,null,2),'application/json');
    },'',false));
    if(client.probe)actions(panel,actionButton("Read-only editor probe",async()=>{
      const probe=asRow(await client.probe!());
      if(!active())return false;
      const id=await client.currentIdentity().catch(()=>undefined);
      if(!active())return false;
      const result={ready:probe.ready===true,sourceRead:probe.sourceRead===true,
        identity:id?{generatorId:id.generatorId,draftId:id.draftId,slug:id.slug}:null};
      const output=node("pre",JSON.stringify(result,null,2));panel.append(output);
    },"",false));
    if(client.restoreSourceBackup&&client.previewSourceRestore){
      const restore=section(panel,"Restore source backup");
      text(restore,"Requires a connected, authorized current Binding. No native Save is performed.","small muted");
      const file=field("Source backup file","","file");file.input.accept=".json";
      const mode=select("Restore scope",[
        {value:"exact-binding",label:"Exact Binding with verified private files"},
        {value:"source-only",label:"Native source only"}]);
      restore.append(file.label,mode.label);
      actions(restore,actionButton("Inspect backup restore",async()=>{
        const source=file.input.files?.[0],requestedMode=mode.input.value==="source-only"?"source-only":"exact-binding";
        if(!source||source.size>64*1024*1024)throw new OperatorInputError("Choose a source backup within the 64 MiB input budget.");
        const authority=writer();
        const valid=()=>authority.valid()&&file.input.files?.[0]===source&&mode.input.value===requestedMode;
        const archive:unknown=JSON.parse(await source.text());
        if(!valid())return false;
        const intent=await client.previewSourceRestore!(archive,requestedMode);
        if(!valid()||!await confirmOperator("Restore "+intent.fileCount+" "+requestedMode+" files in "+
          authority.description+" at revision "+intent.expectedRevision+" · archive "+intent.archiveSha256+"?"))return false;
        if(!valid())return false;
        await client.restoreSourceBackup!(archive,intent);
        if(active())file.input.value="";
      },"",false));
      file.input.addEventListener("change",()=>pendingConfirm?.cancel());
      mode.input.addEventListener("change",()=>pendingConfirm?.cancel());
    }
    if(client.stagePrivateFile&&client.listPrivateFiles){
      const files=section(panel,"Private files");
      text(files,"Stage bytes locally, including offline. Only a verified current Binding can import them into scratch/; unbound files remain quarantined.","small muted");
      const file=field("Private file","","file"),path=field("Scratch path","scratch/");
      const inventory=node("div");files.append(file.label,path.label,inventory);
      file.input.addEventListener("change",()=>{
        pendingConfirm?.cancel();
        const name=file.input.files?.[0]?.name;
        if(name&&path.input.value==="scratch/")path.input.value="scratch/"+name;
      });
      async function listFiles(){
        const rows=await client.listPrivateFiles!();
        if(!active())return false;
        inventory.replaceChildren();
        if(!rows.length)text(inventory,"No staged private files.","small muted");
        for(const entry of rows){
          const row=item(inventory,entry.path,entry.bytes+" bytes · "+entry.state);
          text(row,"SHA-256 "+entry.sha256,"small muted");
          if(entry.state==='COMMITTING'){
            text(row,"Retained for recovery. Check the original publication receipt.","small muted");
            if(client.reconcilePrivateFileImport)actions(row,actionButton("Check private import receipt",async()=>{
              if(!inventory.contains(row))return false;
              await client.reconcilePrivateFileImport!(entry.id);
              return active()&&await listFiles();
            },"",false));
          }
          if(entry.state==='OPEN'&&client.previewPrivateFileImport&&client.importPrivateFile)
            actions(row,actionButton("Review private import",async()=>{
              const authority=writer();
              const intent=await client.previewPrivateFileImport!(entry.id);
              if(!authority.valid()||!inventory.contains(row))return false;
              if(!await confirmOperator("Import "+intent.bytes+" verified bytes to "+intent.path+
                " in "+authority.description+" · SHA-256 "+intent.sha256+
                " · local revision "+intent.expectedLocalRevision+"?"))return false;
              if(!authority.valid()||!inventory.contains(row))return false;
              try{await client.importPrivateFile!(entry.id,intent.expectedLocalRevision);}
              finally{if(active())await listFiles().catch(()=>undefined);}
            },"",false));
        }
      }
      actions(files,actionButton("List staged files",listFiles,"",false),
        actionButton("Stage private file",async()=>{
          const source=file.input.files?.[0],destination=path.input.value;
          if(!source||source.size>16*1024*1024)throw new OperatorInputError("Choose a private file within the 16 MiB file limit.");
          const bytes=new Uint8Array(await source.arrayBuffer());
          if(!active()||file.input.files?.[0]!==source||path.input.value!==destination)return false;
          await client.stagePrivateFile!(destination,bytes);
          if(active()){file.input.value="";await listFiles();}
        },"",false));
    }
    const archive=section(panel,"Legacy archive");
    text(archive,"Operator-only retained data. No Resource editor, import or publication.","small muted");
    if(client.localDrafts){
      actions(archive,actionButton("Inspect retained unpublished drafts",async()=>{
        const result=asRow(await client.localDrafts!());
        if(!active())return false;
        const rows=Array.isArray(result.drafts)?result.drafts:Array.isArray(result.documents)?result.documents:[];
        const prior=archive.querySelector("[data-retained-drafts]");prior?.remove();
        const box=node("div");box.dataset.retainedDrafts="1";archive.append(box);
        if(!rows.length){text(box,"No retained unpublished drafts.","small muted");return;}
        text(box,rows.length+" retained unpublished drafts. Read-only recovery; no Resource editor or publication.");
        actions(box,actionButton("Export unpublished Resource drafts",async()=>{
          if(!active()||!box.isConnected||!await confirmOperator("Download private retained unpublished drafts?"))return false;
          if(!active()||!box.isConnected)return false;
          const data=await client.localDrafts!();
          if(!active()||!box.isConnected)return false;
          client.download("perch-mcp-resource-drafts.json",JSON.stringify(data,null,2),"application/json");
        },"",false));
      },"",false));
    }
    if(client.exportResources&&count(current?.state.libraryRevision)>0&&localApproval==="approved"){
      const snap=current;
      actions(archive,actionButton("Export legacy Resource archive",async()=>{
        const valid=()=>active()&&current===snap&&localApproval==="approved";
        if(!valid()||!await confirmOperator("Download the retained legacy Resource archive? Keep it private."))return false;
        if(!valid())return false;
        const bytes=await client.exportResources!();
        if(bytes.byteLength>8*1024*1024)throw new OperatorInputError("Legacy archive exceeds the compressed archive budget.");
        if(!valid())return false;
        client.download("perch-resource-archive.zip",bytes,"application/zip");
      },"",false));
    }
    renderLocalArtifacts(panel,active);
    if(client.fetchHosts&&client.setFetchHosts){
      const hosts=section(panel,"Approved public fetch hosts");
      text(hosts,"One exact trusted public hostname per line. No schemes, paths, ports, IP literals, credentials, local names or wildcards. Empty denies all. Browser JavaScript cannot independently attest DNS; permissions and POST consent still apply.","small muted");
      const label=node("label","Exact approved public hostnames","field"),area=node("textarea");
      area.setAttribute("aria-label","Exact approved public hostnames");area.spellcheck=false;area.disabled=true;area.rows=5;
      label.append(area);hosts.append(label);
      let loaded=false;
      actions(hosts,actionButton("Load approved fetch hosts",async()=>{
        const values=await client.fetchHosts!();
        if(!active())return false;
        area.value=values.join("\n");area.disabled=false;loaded=true;
      },"",false),actionButton("Save approved fetch hosts",async()=>{
        if(!loaded)throw new OperatorInputError("Load the current approved host list first.");
        const entries=[...new Set(area.value.split(/\r?\n/).map(s=>s.trim().toLowerCase()).filter(Boolean))];
        if(entries.length>64)throw new OperatorInputError("The approved-host budget is 64 exact hostnames.");
        for(const host of entries){
          try{
            const parsed=validatePublicFetchUrl("https://"+host+"/",[host]);
            if(parsed.hostname!==host||parsed.host!==host||parsed.pathname!=="/"||
              parsed.search||parsed.hash||host.split(".").some(label=>label.length>63))throw new Error();
          }catch{throw new OperatorInputError("Enter exact public hostnames only, without schemes, paths, ports or credentials.");}
        }
        if(!active())return false;
        await client.setFetchHosts!(entries);
        if(active())area.value=entries.join("\n");
      },"",false));
    }
  }
  function renderSettings(s:Snapshot|undefined):void{
    headline("Connection settings","The extension and gateway must use compatible v2 versions.");
    const config=client.configuration(),card=section(main,"Gateway","card");
    const origin=field("HTTPS gateway",config.origin||originDraft,"url");card.append(origin.label);
    origin.input.addEventListener("input",()=>{originDraft=origin.input.value;});
    if(config.paired&&localApproval!=="approved"&&client.openPairingSetup){
      const approval=section(main,"Approve this gateway in Firefox","card warning");
      text(approval,"Your gateway credentials are valid locally. Firefox requires one approval on its trusted extension Setup page before Workspace linking and connection can work. Do not recover again.","small");
      actions(approval,button("Open Firefox pairing setup",()=>{
        if(busy)return;
        setupOpened=true;
        void client.openPairingSetup!().then(()=>feedback("Approve the displayed gateway in Firefox Setup, then return here.")).catch(e=>{setupOpened=false;feedback(errorOf(e),true);});
      },"primary"));
    }
    actions(card,actionButton("Check gateway",async()=>{
      const result=asRow(await client.health(origin.input.value));
      if(result.ok!==true)throw new Error("Gateway did not report healthy status.");
    },"",false));
    if(!config.paired){
      text(card,"Already paired this gateway previously? Use recovery. Reinstalling the XPI does not reset Cloudflare pairing.","hint");
      actions(card,
        actionButton("Pair new gateway",async()=>{
          if(!client.promptSecret)throw new Error("Isolated secret prompt unavailable.");
          if(!origin.input.value.trim())
            throw new OperatorInputError("Enter the HTTPS gateway origin before pairing.");
          const canonical=exactGatewayOrigin(origin.input.value);
          const serial=requestSerial;
          const secret=await client.promptSecret("bootstrap");
          if(secret===null||!opened||destroyed||selected!=="Settings"||serial!==requestSerial||
            !main.contains(card)||!actionCurrent?.()||exactGatewayOrigin(origin.input.value)!==canonical)return false;
          try{await client.pair(canonical,secret);}
          catch(e){
            if(codeOf(e)==="BOOTSTRAP_CONSUMED")
              throw new OperatorInputError("This gateway is already paired. Use Recover existing gateway instead.");
            throw e;
          }
          selected="Home";
        }),
        ...(client.recover&&client.promptSecret?
          [actionButton("Recover existing gateway",()=>recoverGateway(origin.input.value),"primary")]:[]));
    }else{
      text(card,"Paired. Credentials are stored only in extension-owned storage.","small muted");
      if(client.recover&&client.promptSecret){
        const recovery=node("details",undefined,"advanced");
        recovery.append(node("summary","Replace pairing credentials"));
        text(recovery,"Use a newly rotated Cloudflare RECOVERY_SECRET if stored credentials are rejected. Recovery revokes previous Grants and leases and pauses Workspaces.","small muted");
        actions(recovery,actionButton("Recover existing gateway",
          ()=>recoverGateway(origin.input.value),"danger"));
        card.append(recovery);
      }
    }
    if(client.recover&&(!config.paired||recoveredHere)){
      const instructions=section(main,"Gateway recovery","card");
      if(recoveredHere){
        text(instructions,"Credentials recovered. Previous Grants and leases were revoked. Open Firefox about:addons → Perch MCP → Preferences → Gateway approval; inspect and approve this new pairing. Then resume the gateway, resume paused Workspaces, rebind editors and authorize MCP clients again.","small");
      }else if(!config.paired){
        text(instructions,"If pairing says BOOTSTRAP_CONSUMED, rotate or set RECOVERY_SECRET in Cloudflare (43–256 characters), deploy the secret, then choose Recover existing gateway above. The secret is entered through Firefox's native prompt.","small muted");
      }else{
        text(instructions,"Recovery requires a freshly rotated RECOVERY_SECRET in Cloudflare. Do not paste secrets into the Perchance editor or diagnostics.","small muted");
      }
    }
    text(card,"XPI source commit: "+xpiBuildId,"small muted");
    if(s){
      const gate=operatorGate(s.state,true),rollout=asRow(s.state.rollout);
      const stateCard=section(main,"MCP status",gate==="READY"?"card good":"card error");
      text(stateCard,gate==="READY"?"19-tool v2 contract enabled (not browser qualification)":
        gate==="CONFIGURE_V2"?"Workspace management enabled; MCP execution disabled":
        "Gateway v2 contract is disabled");
      const flag=(v:unknown)=>v===true?"Enabled":v===false?"Disabled":"Unknown";
      text(stateCard,"Assignment contract: "+(s.state.assignmentContractVersion===2?"v2":"Unknown or legacy")+" · Gateway version: "+(str(s.state.version)||"Unknown"),"small muted");
      text(stateCard,"Execution: "+flag(rollout.developmentContractV2ExecutionEnabled)+" · Binary screenshots: "+flag(rollout.binaryPayloadsEnabled),"small muted");
      text(stateCard,"Actual pixel capture: "+formatAvailability(rollout.actualPixelCapture),"small muted");
      text(stateCard,"Canonical storage: "+(str(rollout.canonicalStorageMode)||"Unknown")+" · Push notifications: "+flag(rollout.pushNotificationsEnabled)+" · Admission budget: "+flag(rollout.admissionBudgetEnabled),"small muted");
      text(stateCard,"OAuth authorization: "+(rollout.oauthGrantPersistence==="UNTIL_REVOKED"?"Until explicitly revoked":"Unknown")+" · Access token lifetime: "+(count(rollout.oauthAccessTokenTtlSeconds)?count(rollout.oauthAccessTokenTtlSeconds)+" seconds":"Unknown"),"small muted");
      if(gate!=="READY")text(stateCard,
        "Enable the missing v2 Worker variable and redeploy. You do not need to pair again.","small");
      if(s.state.paused===true){
        const paused=section(main,"Execution paused","card warning");
        text(paused,"Recovery revoked old credentials and paused Workspaces. If you just recovered, first approve the new pairing in Firefox about:addons → Perch MCP → Preferences → Gateway approval. Then resume the gateway and rebind editors.","small muted");
        actions(paused,actionButton("Resume gateway",resumeGateway,"primary"));
      }
      const oldCount=count(s.legacy.legacyWorkspaces)+count(s.legacy.legacyConnectors);
      if(oldCount>0||legacyRetirementError){
        const old=section(main,"Previous configuration","card");
        text(old,legacyRetirementError??
          "Retiring "+oldCount+" previous Workspace/Connector records automatically.",
          "small muted");
        if(legacyRetirementError)actions(old,button("Retry cleanup",()=>{void refresh();}));
      }

    }else text(main,"Gateway contract, storage, transport and capability status: UNKNOWN — refresh verified Gateway authority.","small muted");
    const diag=section(main,"Diagnostics","card");
    text(diag,"Export sanitized connection and OAuth diagnostics. Source, screenshots and credentials are excluded.","small muted");
    actions(diag,actionButton("Export debug report",async()=>{
      const report=await buildDiagnosticReport(client,options.version,status,!s||localApproval!=="approved");
      if(!opened||destroyed||selected!=="Settings"||!main.contains(diag)||!actionCurrent?.())return false;
      client.download("perch-mcp-diagnostics.json",JSON.stringify(report,null,2),"application/json");
    },"",false));
    renderLocalMaintenance();
    const advanced=node("details",undefined,"advanced");advanced.append(node("summary","Advanced recovery and maintenance"));
    actions(advanced,button("Open recovery",()=>navigate("Recovery")));
    if(client.pauseLocal)actions(advanced,actionButton("Stop this tab",stopLocal,"danger",false));
    main.append(advanced);
  }
  function render():void{
    if(!opened||destroyed)return;
    invalidateScope();main.replaceChildren();
    for(const [tab,b] of tabButtons)b.setAttribute("aria-selected",String(tab===selected));
    main.setAttribute("aria-label",selected==="Agents"?"Connectors":selected);
    subtitle.textContent=statusMessage();
    if(selected==="Recovery"){renderRecovery();return;}
    if(!client.configuration().paired||localApproval!=="approved"){
      selected="Settings";
      for(const [tab,b] of tabButtons)b.setAttribute("aria-selected",String(tab===selected));
      renderSettings(current);return;
    }
    if(!current){
      if(selected==="Settings"){renderSettings(undefined);return;}
      renderEmpty("Gateway status is unavailable. Remote changes are disabled until a fresh snapshot succeeds.");
      return;
    }
    if(refreshButton.disabled&&!lastRefreshSucceeded&&selected!=="Settings"){
      text(main,"Refreshing verified Gateway authority…","hint");return;
    }
    const s=current;
    switch(selected){
      case "Home":renderHome(s);break;
      case "Workspaces":renderWorkspaces(s);break;
      case "Agents":renderConnectors(s);break;
      case "Activity":renderActivity(s);break;
      case "Settings":renderSettings(s);break;
    }
  }
  function close():void {
    if(!opened)return;stopApprovalWatch();pendingConfirm?.cancel();opened=false;++requestSerial;abort?.abort();
    try{dialog.close();}catch{dialog.removeAttribute("open");}
    launcher.focus();
  }
  async function open(tab?:Exclude<Tab,"Home">):Promise<void>{
    if(destroyed)return;
    if(tab&&!tabs.includes(tab))throw new Error("Unknown operator section.");
    if(tab)selected=tab;
    if(!opened){
      opened=true;try{dialog.showModal();}catch{dialog.setAttribute("open","");}
    }
    for(const [name,b] of tabButtons)b.setAttribute("aria-selected",String(name===selected));
    // Neutral first paint. Never flash an erroneous "unavailable" card
    // before the very first authoritative fetch has had a chance to finish.
    if(selected==="Recovery"){render();return;}
    if(!current)main.replaceChildren(node("p","Loading your Workspace…","muted"));
    else render();
    await refresh();
  }
  for(const tab of tabs){
    const title=tab==="Agents"?"Connectors":tab;
    const b=button(title,()=>navigate(tab));b.setAttribute("role","tab");
    b.setAttribute("aria-selected","false");tabButtons.set(tab,b);nav.append(b);
    b.addEventListener("keydown",event=>{
      if(!event.isTrusted&&options.synthetic!==true)return;
      const i=tabs.indexOf(tab);let next:Tab|undefined;
      if(event.key==="ArrowRight")next=tabs[(i+1)%tabs.length];
      if(event.key==="ArrowLeft")next=tabs[(i+tabs.length-1)%tabs.length];
      if(event.key==="Home")next=tabs[0];if(event.key==="End")next=tabs[tabs.length-1];
      if(next){event.preventDefault();navigate(next);tabButtons.get(next)?.focus();}
    });
  }
  nav.setAttribute("role","tablist");
  closeButton.addEventListener("click",e=>{if(e.isTrusted||options.synthetic===true)close();});
  launcher.addEventListener("click",e=>{if(e.isTrusted||options.synthetic===true)void open();});
  refreshButton.addEventListener("click",e=>{if(e.isTrusted||options.synthetic===true)void refresh();});
  dialog.addEventListener("cancel",e=>{e.preventDefault();if(e.isTrusted||options.synthetic===true)close();});
  const hidden=()=>{
    if(doc.visibilityState==="hidden"){
      stopApprovalWatch();pendingConfirm?.cancel();if(actionCurrent)actionCurrent=()=>false;
      lastRefreshSucceeded=false;++requestSerial;abort?.abort();refreshButton.disabled=false;current=undefined;recoveryDetails.clear();render();
    }else if(opened&&!busy)void refresh();
  };
  const focused=()=>{if(opened&&!busy&&setupOpened)void refresh();};
  doc.defaultView?.addEventListener("focus",focused);
  doc.addEventListener("visibilitychange",hidden);
  dialog.addEventListener("keydown",e=>{if(e.key==="Escape"&&(e.isTrusted||options.synthetic===true)){e.preventDefault();close();}});
  return {open,close,refresh,
    setStatus(value:ManagerStatus){status={...value};const label=statusMessage();launcher.setAttribute("aria-label","Perch MCP — "+label);if(opened)subtitle.textContent=label;},
    destroy(){destroyed=true;close();abort?.abort();doc.removeEventListener("visibilitychange",hidden);
      doc.defaultView?.removeEventListener("focus",focused);host.remove();}
  };
}
