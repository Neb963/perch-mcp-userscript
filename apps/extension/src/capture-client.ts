import { BrowserError, base64ToBytes, digest } from "./native-types.js";
import { decodePngInFirefox, verifyCapturedPng,
  type PngPixelDecoder } from "./capture-png.js";
import { encodeVerifiedCapture } from './capture-encoding.js';
import type { PreviewCapturePort } from "./development-preview.js";
import { measurePreviewPixelRegion,
  samePreviewPixelRegion } from "./capture-geometry.js";
import type { ExtensionSender } from "./state-broker.js";
import { parseCaptureRequest, type CaptureScope,
  type CaptureServiceResult } from "./capture-service.js";
import { captureElapsedDeadline } from '../../../packages/contracts/src/canonical-operation.js';

export interface CaptureExtensionRuntime {
  id: string;
  getURL(path: string): string;
  sendMessage(message: unknown): Promise<unknown>;
  onMessage: {
    addListener(handler: (message: unknown, sender: ExtensionSender) =>
      Promise<unknown> | undefined): void;
  };
}
export const CAPTURE_PROOF_MESSAGE = "PERCH_PREVIEW_CAPTURE_PROOF_V1" as const;
function denied(message:string,code="CAPTURE_DENIED"):never {
  throw new BrowserError(code,message,
    "No screenshot was accepted. Verify the original Grant and PreviewRevision.");
}
/** Firefox-only isolated content entry; never expose this to page scripts.
 * The background needs its own independent Grant/Target/Binding revalidation.
 */
export function createFirefoxPreviewCapturePort(
  runtime: CaptureExtensionRuntime,
  decodePixels: PngPixelDecoder = decodePngInFirefox,
): PreviewCapturePort {
  const flights = new Map<string,{
    request: ReturnType<typeof parseCaptureRequest>;
    input: Parameters<PreviewCapturePort["capture"]>[0];
  }>();
  runtime.onMessage.addListener((message,sender) => {
    if (!message || typeof message!=="object" || Array.isArray(message) ||
      (message as {type?:unknown}).type!==CAPTURE_PROOF_MESSAGE) return undefined;
    const record=message as {type:string;requestId?:unknown};
    if(sender.id!==runtime.id || (sender.url!==undefined &&
      !sender.url.startsWith(runtime.getURL("")))) return undefined;
    if(typeof record.requestId!=="string") return undefined;
    const flight=flights.get(record.requestId);
    if(!flight)return undefined;
    return (async()=>{
      try {
        await flight.input.verifyCurrent();
        if(flight.input.signal.aborted)denied("Screenshot was cancelled.","CANCELLED");
        const region=measurePreviewPixelRegion(flight.input.frame,
          flight.input.document,flight.input.maxDimension);
        if(!samePreviewPixelRegion(region,flight.request.region))
          denied("Preview frame rectangle changed during capture.");
        return {ok:true,requestId:record.requestId,
          scope:flight.request.scope,region};
      } catch {
        return {ok:false,requestId:record.requestId,code:"CAPTURE_DENIED"};
      }
    })();
  });
  return { capture: async input => {
    const {envelope,identity,frame,document,sourceRevision,previewRevision,
      previewEpoch,maxDimension,maxWidth,maxHeight,signal}=input;
    if(signal.aborted)denied("Screenshot cancelled.","CANCELLED");
    if(!envelope.permissions.includes("CAPTURE_PREVIEW")||!envelope.permissions.includes("PREVIEW_CONTROL"))
      denied("Current operation does not contain screenshot permission.","REVOKED");
    if(sourceRevision!==previewRevision)
      denied("Current PreviewRevision is stale.","STALE_REVISION");
    const region=measurePreviewPixelRegion(frame,document,maxDimension);
    if(maxWidth!==undefined && region.width>maxWidth+0.01 ||
       maxHeight!==undefined && region.height>maxHeight+0.01)
      denied("Screenshot requested resizing that cannot preserve exact pixels.");
    const scope:CaptureScope={
      target:envelope.target,workspaceId:envelope.workspaceId,
      connectorId:envelope.connectorId,grantId:envelope.grantId,
      assignmentGeneration:envelope.assignmentGeneration,
      bindingGeneration:envelope.bindingGeneration,
      bindingRevision:envelope.bindingRevision,
      permissionRevision:envelope.permissionRevision,
      policyRevision:envelope.policyRevision,epoch:envelope.epoch,
      tabInstanceId:envelope.tabInstanceId,operationId:envelope.operationId,
      generatorId:identity.generatorId,draftId:identity.draftId,
      sourceRevision,previewRevision,previewEpoch,
      deadlineMs:Math.min(envelope.deadlineMs,Date.now()+30000,input.captureAuthority?.expiresAt??Infinity),
    };
    const requestedAt=Date.now();
    const expired=captureElapsedDeadline(scope.deadlineMs,requestedAt);
    const request=parseCaptureRequest({
      type:"PERCH_PREVIEW_CAPTURE_V1",requestId:crypto.randomUUID(),
      scope,region,maxDimension,
      ...(input.captureAuthority?.sequence===undefined?{}:{captureSequence:input.captureAuthority.sequence}),
    });
    let raw:unknown;
    flights.set(request.requestId,{request,input});
    try { raw=await runtime.sendMessage(request); }
    catch {
      denied("Firefox screenshot extension did not acknowledge the operation.",
        "CAPTURE_EFFECT_UNKNOWN");
    } finally {
      flights.delete(request.requestId);
    }
    if(signal.aborted)denied("Screenshot was cancelled.","CANCELLED");
    // Never trust malformed or stale extension messaging as pixels.
    if(!raw||typeof raw!=="object"||Array.isArray(raw))
      denied("Screenshot response was invalid.","INVALID_IMAGE");
    const result=raw as Partial<CaptureServiceResult> & {code?:unknown};
    // The background is an extension-owned endpoint. Propagate only its fixed,
    // classified failures; never arbitrary text or data from a failed response.
    if(result.ok!==true&&result.requestId===request.requestId&&typeof result.code==="string"&&
      ["CAPTURE_DENIED","CAPTURE_FAILED","CAPTURE_BUSY","REVOKED","SCOPE_DENIED","STALE_REVISION","STALE_EPOCH",
       "TIMEOUT","CANCELLED","INVALID_INPUT","INVALID_IMAGE","LIMIT_EXCEEDED","UNSUPPORTED_INTERFACE"].includes(result.code))
      denied("Privileged capture rejected the current operation.",result.code);
    if(result.ok!==true||result.requestId!==request.requestId||
      !Array.isArray(result.content)||result.content.length!==1||
      result.content[0]?.type!=="image"||
      result.content[0].mimeType!=="image/png"||
      typeof result.content[0].data!=="string"||
      typeof result.sha256!=="string"||!/^[a-f0-9]{64}$/.test(result.sha256)||
      !Number.isSafeInteger(result.byteLength)||result.byteLength!<1||
      result.byteLength!>1024*1024||
      !Number.isSafeInteger(result.width)||!Number.isSafeInteger(result.height)||
      result.width!<1||result.height!<1||
      result.width!>maxDimension||result.height!>maxDimension||
      !Number.isSafeInteger(result.capturedAt)||result.capturedAt!<requestedAt||result.capturedAt!>Date.now())
      denied("Screenshot response did not verify the bound operation.","INVALID_IMAGE");
    const encoded=result.content[0].data;
    if(encoded.length===0 || encoded.length>Math.ceil(1024*1024/3)*4 ||
      encoded.length%4 || !/^[A-Za-z0-9+/]*={0,2}$/.test(encoded))
      denied("Screenshot image transport is malformed.","INVALID_IMAGE");
    let bytes:Uint8Array;
    try {bytes=base64ToBytes(encoded);}
    catch{return denied("Screenshot image transport could not decode.","INVALID_IMAGE");}
    if(bytes.length!==result.byteLength ||
       await digest(bytes)!==result.sha256)
      denied("Screenshot digest or byte length changed during transport.","INVALID_IMAGE");
    // Validate independently at the final content boundary, not just inside
    // the privileged capture service. A correctly hashed arbitrary payload
    // or mismatched background dimensions must never reach the MCP result.
    const verified=await verifyCapturedPng("data:image/png;base64,"+encoded,{
      width:region.width,height:region.height,maxDimension,
    },decodePixels);
    if(verified.sha256!==result.sha256 ||
       verified.length!==result.byteLength ||
       verified.width!==result.width ||
       verified.height!==result.height)
      denied("Screenshot metadata differs from decoded preview pixels.","INVALID_IMAGE");
    const encodedImage=await encodeVerifiedCapture(verified,input.format,input.quality);
    // The background already checks before/after capture; this last content
    // fence closes the race between its response and result publication.
    await input.verifyCurrent();
    if(signal.aborted)denied("Screenshot was cancelled.","CANCELLED");
    if(expired())denied("Screenshot authorization expired before publication.","TIMEOUT");
    const finalRegion=measurePreviewPixelRegion(frame,document,maxDimension);
    if(!samePreviewPixelRegion(finalRegion,region))
      denied("Preview geometry changed after screenshot response.","STALE_REVISION");
    return {...encodedImage,capturedAt:result.capturedAt!,region};
  } };
}
