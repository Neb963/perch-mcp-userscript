import { BrowserError } from "./native-types.js";
import { captureScopeSchema, type CaptureScope } from "../../../packages/contracts/src/operations-v2.js";
import { captureElapsedBudget } from '../../../packages/contracts/src/canonical-operation.js';
export type { CaptureScope } from "../../../packages/contracts/src/operations-v2.js";
import { authorizeStorageSender, type ExtensionSender } from "./state-broker.js";
import { type PreviewPixelRegion, samePreviewPixelRegion } from "./capture-geometry.js";
import { decodePngInFirefox, verifyCapturedPng, type VerifiedPng } from "./capture-png.js";
import {isCanonicalUuid} from '../../../packages/contracts/src/uuid.js';

const TYPE = "PERCH_PREVIEW_CAPTURE_V1";
const MAX_CAPTURE_MS = 30000;

export interface CaptureRequest {
  type: typeof TYPE;
  requestId: string;
  scope: CaptureScope;
  region: PreviewPixelRegion;
  maxDimension?: 1024 | 2048;
  captureSequence?:number;
}
export interface CaptureAuthorization {
  /** Must be based on live Grant/Target/Binding/Epoch, independent of request.
   * Never use an allow-all authorizer in production.
   */
  revalidate(request: CaptureRequest, sender: ExtensionSender, phase:'claim'|'verify'): Promise<{
    scope: CaptureScope;
    region: PreviewPixelRegion;
    tabId: number;
    documentId: string;
    permitted: true;
    expiresAt?:number;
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
  capturedAt: number;
}
function deny(message: string,code="CAPTURE_DENIED"):never {
  throw new BrowserError(code,message,
    "Discard pixels and inspect the existing authorized operation; never use full-tab fallback.");
}
function validRegion(value:unknown,max:number):value is PreviewPixelRegion{
  if(!value||typeof value!=="object"||Array.isArray(value))return false;
  const r=value as Partial<PreviewPixelRegion>;
  return [r.x,r.y,r.width,r.height,r.viewportWidth,r.viewportHeight,
    r.scrollX,r.scrollY,r.dpr,r.displayScale,r.logicalWidth,r.logicalHeight]
    .every(x=>typeof x==="number"&&Number.isFinite(x)) &&
    Object.keys(r).length===12 &&
    [r.x,r.y,r.width,r.height,r.logicalWidth,r.logicalHeight].every(Number.isSafeInteger)&&
    r.scrollX!>=0&&r.scrollY!>=0&&r.x!>=r.scrollX!&&r.y!>=r.scrollY!&&
    r.width!>=1&&r.height!>=1&&r.logicalWidth!>=1&&r.logicalHeight!>=1&&
    r.dpr!>0&&r.displayScale!>0&&r.displayScale!<=1&&
    r.viewportWidth!>=1&&r.viewportHeight!>=1&&
    r.width!<=max&&r.height!<=max&&
    r.x!+r.width!<=r.scrollX!+r.viewportWidth!&&
    r.y!+r.height!<=r.scrollY!+r.viewportHeight!;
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
  if(value.type!==TYPE||!isCanonicalUuid(value.requestId,4)||
    !value.scope||typeof value.scope!=="object"||Array.isArray(value.scope)||
    (value.maxDimension!==undefined&&value.maxDimension!==1024&&value.maxDimension!==2048)||
    (value.captureSequence!==undefined&&(typeof value.captureSequence!=='number'||!Number.isSafeInteger(value.captureSequence)||value.captureSequence<0||value.captureSequence>127))||
    Object.keys(value).some(k=>!["type","requestId","scope","region","maxDimension","captureSequence"].includes(k)))
    deny("Malformed screenshot request.","INVALID_INPUT");
  const scope=value.scope as CaptureScope;
  if(!captureScopeSchema.safeParse(scope).success||!validRegion(value.region,value.maxDimension??1024))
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
    const scopeRemaining=captureElapsedBudget(request.scope.deadlineMs);
    let expiresAt:number|undefined,originalRemaining:(()=>number)|undefined;
    const remaining=()=>Math.min(scopeRemaining(),originalRemaining?.()??Infinity);
    const authorize=async(phase:'claim'|'verify')=>{
      if(!remaining())
        deny("Screenshot operation expired.","TIMEOUT");
      const proof=await this.authorization.revalidate(request,sender,phase);
      if(!remaining())deny('Screenshot operation expired during authorization.','TIMEOUT');
      if(!proof||proof.permitted!==true||
        proof.documentId!==sender.documentId||
        proof.tabId!==sender.tab?.id||
        !matchingScope(proof.scope,request.scope)||
        !validRegion(proof.region,request.maxDimension??1024)||
        !samePreviewPixelRegion(proof.region,request.region))
        deny("Current Grant/Binding/PreviewRevision or frame geometry does not match.");
      const proofExpiry=proof.expiresAt??request.scope.deadlineMs;
      if(!Number.isSafeInteger(proofExpiry)||proofExpiry>request.scope.deadlineMs||
        (request.captureSequence!==undefined&&(proof.expiresAt===undefined||expiresAt!==undefined&&expiresAt!==proofExpiry)))
        deny('The original capture expiry could not be verified.');
      if(expiresAt===undefined||proofExpiry<expiresAt){
        const previous=originalRemaining,narrowed=captureElapsedBudget(proofExpiry);
        expiresAt=proofExpiry;
        originalRemaining=previous?()=>Math.min(previous(),narrowed()):narrowed;
      }
      if(!remaining())
        deny("Screenshot operation expired during authorization.","TIMEOUT");
      return proof;
    };
    await authorize(request.captureSequence===undefined?'verify':'claim');
    const tabId=sender.tab!.id!;
    if(this.inFlight.has(tabId))
      deny("A screenshot is already active for this tab.","CAPTURE_BUSY");
    this.inFlight.add(tabId);
    let captureTask: Promise<string> | undefined;
    let captureSettled=true;
    try{
      const rect=request.region;
      const budget=remaining();
      if(budget<=0)deny("Screenshot operation expired.","TIMEOUT");
      let timerId:ReturnType<typeof setTimeout>|undefined;
      const timer=new Promise<never>((_,reject)=>{
        timerId=setTimeout(()=>reject(new BrowserError("TIMEOUT",
          "Firefox screenshot did not finish before the authorization deadline.")),budget);
      });
      let imageUrl:string;
      try{
        captureTask=this.capture.captureTab(tabId,{format:"png",scale:1,
          rect:{x:rect.x,y:rect.y,width:rect.width,height:rect.height}});
        // Only a successfully started asynchronous capture owns a late-settlement fence.
        captureSettled=false;
        void captureTask.then(()=>{captureSettled=true;},()=>{captureSettled=true;});
        imageUrl=await Promise.race([captureTask,timer]);
      }catch(error){
        if(error instanceof BrowserError && error.code==="TIMEOUT")throw error;
        return deny("Firefox could not provide an authorized preview screenshot.","CAPTURE_FAILED");
      }finally {clearTimeout(timerId);}
      const capturedAt=Date.now();
      const png=await verifyCapturedPng(imageUrl,
        {width:rect.width,height:rect.height,
          maxDimension:request.maxDimension??1024},this.decoder);
      await authorize('verify'); // Discard bytes if Grant, iframe, page or revision changed.
      return {ok:true,requestId:request.requestId,content:png.content,
        sha256:png.sha256,byteLength:png.length,width:png.width,height:png.height,capturedAt};
    }finally{
      if(captureSettled)this.inFlight.delete(tabId);
      else if(captureTask)
        void captureTask.then(()=>this.inFlight.delete(tabId),
          ()=>this.inFlight.delete(tabId));
      // A timed-out underlying browser capture remains fenced until settled.
    }
  }
}
