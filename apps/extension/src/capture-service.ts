import { BrowserError } from "../../userscript/src/native-types.js";
import { parseTarget, validGeneration } from "../../../packages/contracts/src/target.js";
import { authorizeStorageSender, type ExtensionSender } from "./state-broker.js";
import { type PreviewPixelRegion, samePreviewPixelRegion } from "./capture-geometry.js";
import { decodePngInFirefox, verifyCapturedPng, type VerifiedPng } from "./capture-png.js";

const TYPE = "PERCH_PREVIEW_CAPTURE_V1";
const opaque = /^[A-Za-z0-9_-]{1,128}$/;
const uuid = /^[a-f0-9-]{36}$/;
const MAX_CAPTURE_MS = 30000;

export interface CaptureScope {
  target: string;
  workspaceId: string;
  connectorId: string;
  grantId: string;
  assignmentGeneration: number;
  bindingGeneration: number;
  bindingRevision: number;
  permissionRevision: number;
  policyRevision: number;
  epoch: number;
  tabInstanceId: string;
  operationId: string;
  generatorId: string;
  draftId: string;
  sourceRevision: string;
  previewRevision: string;
  previewEpoch: number;
  deadlineMs: number;
}
export interface CaptureRequest {
  type: typeof TYPE;
  requestId: string;
  scope: CaptureScope;
  region: PreviewPixelRegion;
  maxDimension?: 1024 | 2048;
}
export interface CaptureAuthorization {
  /** Must be based on live Grant/Target/Binding/Epoch, independent of request.
   * See EX4 owner contract. Never use an allow-all authorizer in production.
   */
  revalidate(request: CaptureRequest, sender: ExtensionSender): Promise<{
    scope: CaptureScope;
    region: PreviewPixelRegion;
    tabId: number;
    documentId: string;
    permitted: true;
  } | null>;
}
export interface CaptureBrowserAPI {
  captureTab(tabId: number, options: {
    format: "png"; scale: 1;
    rect: {x:number;y:number;width:number;height:number};
  }): Promise<string>;
}
export interface CaptureServiceResult {
  ok: true;
  requestId: string;
  /** Exactly one MCP image block. No image bytes in logs or receipts. */
  content: VerifiedPng["content"];
  sha256: string;
  byteLength: number;
  width: number;
  height: number;
}
function deny(message: string,code="CAPTURE_DENIED"):never {
  throw new BrowserError(code,message,
    "Discard pixels and inspect the existing authorized operation; never use full-tab fallback.");
}
function validRegion(value:unknown,max:number):value is PreviewPixelRegion{
  if(!value||typeof value!=="object"||Array.isArray(value))return false;
  const r=value as Partial<PreviewPixelRegion>;
  return [r.x,r.y,r.width,r.height,r.viewportWidth,r.viewportHeight]
    .every(x=>typeof x==="number"&&Number.isFinite(x)) &&
    r.x!>=0&&r.y!>=0&&r.width!>=1&&r.height!>=1&&
    r.viewportWidth!>=1&&r.viewportHeight!>=1&&
    r.width!<=max&&r.height!<=max&&
    r.x!+r.width!<=r.viewportWidth!+0.001&&
    r.y!+r.height!<=r.viewportHeight!+0.001;
}
function validScope(scope:CaptureScope):boolean {
  try {
    const target=parseTarget(scope.target);
    if(scope.workspaceId!==target.workspaceId ||
      scope.assignmentGeneration!==target.assignmentGeneration ||
      scope.bindingGeneration!==target.bindingGeneration)return false;
    const names=[scope.workspaceId,scope.connectorId,scope.grantId,
      scope.tabInstanceId,scope.operationId];
    if(names.some(x=>typeof x!=="string"||!opaque.test(x)))return false;
    if([scope.assignmentGeneration,scope.bindingGeneration,
      scope.bindingRevision,scope.permissionRevision,scope.policyRevision,
      scope.epoch,scope.previewEpoch,scope.deadlineMs]
      .some(x=>!validGeneration(x))||scope.epoch<1)return false;
    if(![scope.sourceRevision,scope.previewRevision,scope.generatorId,scope.draftId]
      .every(x=>typeof x==="string"&&x.length>0&&x.length<=512))return false;
    return true;
  }catch{return false;}
}
function matchingScope(a:CaptureScope,b:CaptureScope):boolean{
  const keys=Object.keys(a) as (keyof CaptureScope)[];
  return keys.length===Object.keys(b).length&&
    keys.every(key=>a[key]===b[key]);
}
/** Strict parser runs before any application authorization or capture. */
export function parseCaptureRequest(raw: unknown): CaptureRequest {
  if(!raw||typeof raw!=="object"||Array.isArray(raw))
    deny("Malformed screenshot request.","INVALID_INPUT");
  const value=raw as Record<string,unknown>;
  if(value.type!==TYPE||typeof value.requestId!=="string"||!uuid.test(value.requestId)||
    !value.scope||typeof value.scope!=="object"||Array.isArray(value.scope)||
    (value.maxDimension!==undefined&&value.maxDimension!==1024&&value.maxDimension!==2048)||
    Object.keys(value).some(k=>!["type","requestId","scope","region","maxDimension"].includes(k)))
    deny("Malformed screenshot request.","INVALID_INPUT");
  const scope=value.scope as CaptureScope;
  if(!validScope(scope)||Object.keys(scope).length!==Object.keys({
    target:1,workspaceId:1,connectorId:1,grantId:1,assignmentGeneration:1,
    bindingGeneration:1,bindingRevision:1,permissionRevision:1,policyRevision:1,
    epoch:1,tabInstanceId:1,operationId:1,generatorId:1,draftId:1,
    sourceRevision:1,previewRevision:1,previewEpoch:1,deadlineMs:1,
  }).length||!validRegion(value.region,value.maxDimension??1024))
    deny("Screenshot Target, revision or rectangle is invalid.","INVALID_INPUT");
  if(scope.deadlineMs<=Date.now()||scope.deadlineMs>Date.now()+MAX_CAPTURE_MS)
    deny("Screenshot authorization deadline is invalid.","TIMEOUT");
  return value as unknown as CaptureRequest;
}
/** Privileged implementation for exact rect only. Caller MUST provide a
 * live authoritative Grant and bound-document revalidation callback.
 * This service has no whole-tab or arbitrary screenshot interface.
 */
export class FirefoxCaptureService {
  private readonly inFlight=new Set<number>();
  constructor(private readonly extensionId:string,
    private readonly capture:CaptureBrowserAPI,
    private readonly authorization:CaptureAuthorization,
    private readonly decoder:typeof decodePngInFirefox=decodePngInFirefox) {}
  async captureCurrentPreview(raw:unknown,sender:ExtensionSender):Promise<CaptureServiceResult>{
    const request=parseCaptureRequest(raw);
    if(!authorizeStorageSender(sender,this.extensionId))
      deny("Browser sender is not the bound top-level Perchance document.");
    const start=Date.now();
    const authorize=async()=>{
      if(Date.now()>request.scope.deadlineMs)
        deny("Screenshot operation expired.","TIMEOUT");
      const proof=await this.authorization.revalidate(request,sender);
      if(!proof||proof.permitted!==true||
        proof.documentId!==sender.documentId||
        proof.tabId!==sender.tab?.id||
        !matchingScope(proof.scope,request.scope)||
        !validRegion(proof.region,request.maxDimension??1024)||
        !samePreviewPixelRegion(proof.region,request.region))
        deny("Current Grant/Binding/PreviewRevision or frame geometry does not match.");
      return proof;
    };
    await authorize();
    const tabId=sender.tab!.id!;
    if(this.inFlight.has(tabId))
      deny("A screenshot is already active for this tab.","CAPTURE_BUSY");
    this.inFlight.add(tabId);
    let captureTask: Promise<string> | undefined;
    let captureSettled=true;
    try{
      const rect=request.region;
      const remaining=Math.min(MAX_CAPTURE_MS,request.scope.deadlineMs-Date.now());
      if(remaining<=0)deny("Screenshot operation expired.","TIMEOUT");
      let timerId:ReturnType<typeof setTimeout>|undefined;
      const timer=new Promise<never>((_,reject)=>{
        timerId=setTimeout(()=>reject(new BrowserError("TIMEOUT",
          "Firefox screenshot did not finish before the authorization deadline.")),remaining);
      });
      let imageUrl:string;
      try{
        captureSettled=false;
        captureTask=this.capture.captureTab(tabId,{format:"png",scale:1,
          rect:{x:rect.x,y:rect.y,width:rect.width,height:rect.height}});
        void captureTask.then(()=>{captureSettled=true;},()=>{captureSettled=true;});
        imageUrl=await Promise.race([captureTask,timer]);
      }catch(error){
        if(error instanceof BrowserError && error.code==="TIMEOUT")throw error;
        return deny("Firefox could not provide an authorized preview screenshot.","CAPTURE_FAILED");
      }finally {clearTimeout(timerId);}
      const png=await verifyCapturedPng(imageUrl,
        {width:rect.width,height:rect.height,
          maxDimension:request.maxDimension??1024},this.decoder);
      await authorize(); // Discard bytes if Grant, iframe, page or revision changed.
      if(Date.now()-start>MAX_CAPTURE_MS)
        deny("Screenshot operation took longer than its authorization scope.","TIMEOUT");
      return {ok:true,requestId:request.requestId,content:png.content,
        sha256:png.sha256,byteLength:png.length,width:png.width,height:png.height};
    }finally{
      if(captureSettled)this.inFlight.delete(tabId);
      else if(captureTask)
        void captureTask.then(()=>this.inFlight.delete(tabId),
          ()=>this.inFlight.delete(tabId));
      // A timed-out underlying browser capture remains fenced until settled.
    }
  }
}
