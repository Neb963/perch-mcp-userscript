import { startPerchMcpExtension, pausePerchMcpExtension,
  openPerchMcpExtensionManager,
  type BrowserPlatform } from "./main.js";
import { BrowserError } from "./native-types.js";
import { NativeAdapter } from "./adapter.js";
import { inspectNativeRecovery,nativeRecoveryPaths } from "./native-recovery-proof.js";
import { resolveNativePageRealm } from "./page-context.js";
import { BackgroundStateClient,type ExtensionRuntime,
  type ExtensionSender } from "./state-broker.js";
import { BackgroundGatewayClient } from './gateway-control.js';
import { BOOT_CHANNEL } from "./activation-handler.js";
import { INSTALLATION_KEY } from "./activation.js";
import { APP_VERSION } from "../../../packages/contracts/src/index.js";
import { createFirefoxPreviewCapturePort } from "./capture-client.js";
import { createExtensionComputeWorker, type ExtensionWorkerPort } from "./compute-worker-port.js";
import { DOCUMENT_PING_MESSAGE, PAUSE_MESSAGE, OPEN_MANAGER_MESSAGE, PAIRING_SETUP_CHANNEL,NATIVE_RECOVERY_PROOF_MESSAGE } from "./protocol.js";

interface Runtime extends ExtensionRuntime {
  getURL(path:string):string;
  sendMessage(message:unknown):Promise<unknown>;
  connect(connectInfo:{name:string}):ExtensionWorkerPort;
}
declare const browser:{runtime:Runtime};
declare const cloneInto:
  | ((value:unknown,target:unknown)=>unknown) | undefined;
const validIdentity=/^[a-f0-9-]{36}$/;
let started=false;
let activationStarted=false;
function trustedBackground(sender:ExtensionSender):boolean {
  return sender.id===browser.runtime.id &&
    (sender.url===undefined ||
      sender.url.startsWith(browser.runtime.getURL("")));
}
browser.runtime.onMessage.addListener((message,sender)=>{
  if(!message||typeof message!=="object"||Array.isArray(message)||
     !trustedBackground(sender))return undefined;
  const value=message as Record<string,unknown>;
  if(value.type===DOCUMENT_PING_MESSAGE) {
    if(typeof value.requestId!=="string" ||
       !/^[a-f0-9-]{36}$/.test(value.requestId))
      return undefined;
    return Promise.resolve({ok:true,requestId:value.requestId,
      origin:location.origin});
  }
  if(value.type===NATIVE_RECOVERY_PROOF_MESSAGE){
    if(Object.keys(value).sort().join(",")!=="identityDigest,paths,requestId,type"||
       typeof value.requestId!=="string"||!validIdentity.test(value.requestId)||
       typeof value.identityDigest!=="string"||!(/^[a-f0-9]{64}$/).test(value.identityDigest)||
       !nativeRecoveryPaths(value.paths)||window.top!==window||location.origin!=="https://perchance.org")
      return undefined;
    const requestId=value.requestId;
    const page=resolveNativePageRealm(window);
    if(!page)return Promise.resolve({ok:false,requestId,code:"UNSUPPORTED_INTERFACE"});
    return inspectNativeRecovery(new NativeAdapter(page),value.identityDigest,value.paths)
      .then(proof=>({ok:true,requestId,proof}))
      .catch(error=>({ok:false,requestId,code:error instanceof BrowserError?error.code:"SOURCE_READBACK_UNAVAILABLE"}));
  }
  if(value.type===OPEN_MANAGER_MESSAGE) {
    if(Object.keys(value).length!==2 || typeof value.requestId!=="string" ||
       !validIdentity.test(value.requestId))return undefined;
    const opened=openPerchMcpExtensionManager();
    return Promise.resolve({ok:opened,requestId:value.requestId,
      ...(opened?{}:{code:"OPERATOR_NOT_READY"})});
  }
  if(value.type===PAUSE_MESSAGE) {
    if(Object.keys(value).length!==2||typeof value.requestId!=="string"||
       !/^[a-f0-9-]{36}$/.test(value.requestId))return undefined;
    activationStarted=false;
    const requestId=value.requestId;
    return pausePerchMcpExtension().then(()=>({
      ok:true,requestId,paused:true,
    })).catch(()=>({ok:false,requestId,code:"PAUSE_EFFECT_UNKNOWN"}));
  }
  return undefined;
});
async function bootstrap():Promise<void>{
  if(started||activationStarted)return;
  if(window.top!==window||location.origin!=="https://perchance.org"||
    /^\/(?:ai-agent|upload|login|signup)(?:\/|$)/.test(location.pathname))return;
  const requestId=crypto.randomUUID();
  const raw=await browser.runtime.sendMessage({type:BOOT_CHANNEL,requestId});
  if(!raw||typeof raw!=="object"||Array.isArray(raw))return;
  const state=raw as Record<string,unknown>;
  if(state.ok!==true||state.requestId!==requestId||state.active!==true)return;
  const page=resolveNativePageRealm(window);
  if(!page||typeof cloneInto!=="function")
    throw new BrowserError("UNSUPPORTED_INTERFACE",
      "Firefox isolated page-realm adapter is unavailable; extension remains inactive.");
  const store=new BackgroundStateClient(browser.runtime);
  const identity=await store.get<string>(INSTALLATION_KEY);
  if(typeof identity!=="string"||!validIdentity.test(identity))
    throw new BrowserError("ACTIVATION_IDENTITY_MISMATCH",
      "Operator-approved Firefox identity is absent; no new identity was generated.");
  // This extension has no access to retired standalone local storage. Pairing is
  // always explicit and cannot silently inherit an old installation ID.
  const clone=cloneInto;
  async function pairingSetup(action:"status"|"open"):Promise<Record<string,unknown>>{
    const requestId=crypto.randomUUID();
    const raw=await browser.runtime.sendMessage({type:PAIRING_SETUP_CHANNEL,action,requestId});
    if(!raw||typeof raw!=="object"||Array.isArray(raw))
      throw new BrowserError("PAIRING_SETUP_UNAVAILABLE","Firefox pairing readiness was not verified.");
    const reply=raw as Record<string,unknown>;
    if(reply.requestId!==requestId||reply.ok!==true)
      throw new BrowserError(typeof reply.code==="string"?reply.code:"PAIRING_SETUP_UNAVAILABLE",
        "Firefox pairing readiness was not verified. Open the extension Setup page.");
    return reply;
  }
  const platform:BrowserPlatform={
    store,page,
    gateway:new BackgroundGatewayClient(browser.runtime),
    storageLease:store,
    operatorStop:(scope,workspace,action)=>store.operatorStop(scope,workspace,action),
    operatorTransition:(scope,command)=>store.operatorTransition(scope,command),
    storageDiagnostics:()=>store.diagnostics(),
    localPairingStatus:async()=> (await pairingSetup("status")).approved===true,
    openPairingSetup:async()=>{await pairingSetup("open");},
    cloneInto:(value,target)=>clone(value,target),
    environment:{injectInto:"content",name:"Firefox WebExtension",
      version:APP_VERSION},
    copy:async text=>navigator.clipboard.writeText(text),
    registerMenu:()=>{/* Manager has its own native launcher and browser action. */},
    capture:createFirefoxPreviewCapturePort(browser.runtime),
    createComputeWorker:()=>createExtensionComputeWorker(name=>browser.runtime.connect({name})),
  };
  activationStarted=true;
  started=true;
  startPerchMcpExtension(platform);
}
void bootstrap().catch(error=>{
  // No raw keys, pairing tokens, source or page content in diagnostics.
  console.warn("Perch MCP Firefox",{
    code:error instanceof BrowserError?error.code:"BOOTSTRAP_DENIED",
    active:false,
  });
});
