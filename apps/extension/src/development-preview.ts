import { browserToolSchemas, type BrowserToolV2 } from '../../../packages/contracts/src/development-v2.js';
import { previewEffectIntentPayload } from '../../../packages/contracts/src/effect-plan.js';
import { capturePermitPayload, previewEffectExecutionPayload, type BrowserEnvelopeV2, type CaptureScope } from '../../../packages/contracts/src/operations-v2.js';
import {isCanonicalUuid} from '../../../packages/contracts/src/uuid.js';
import { ExecutionError } from './compute.js';
import { publishViaRestrictedChannel, type DevelopmentContext } from './development-v2.js';
import { FilesystemV2, type FilesystemCallScope } from './filesystem-v2.js';
import { BrowserError, base64ToBytes, bytesToBase64, digest, utf8, type NativeIdentity } from './native-types.js';
import { createNativePreviewBridge, PreviewAdapter, projectDiagnosticEntry } from './preview.js';
import type { CaptureFormat,EncodedCapture } from './capture-encoding.js';
import type { PreviewPixelRegion } from './capture-geometry.js';

/** Inject only from a trusted Firefox extension isolated content entry.
 * No privileged page RPC or fallback renderer.
 */
export interface PreviewCapturePort {
  capture(input: {
    envelope: BrowserEnvelopeV2;
    identity: NativeIdentity;
    frame: HTMLIFrameElement;
    document: Document;
    sourceRevision: string;
    previewRevision: string;
    previewEpoch: number;
    maxDimension: 1024 | 2048;
    format?: CaptureFormat;
    quality?: number;
    maxWidth?: number;
    maxHeight?: number;
    signal: AbortSignal;
    captureAuthority?:{sequence?:number;expiresAt:number};
    verifyCurrent: () => Promise<void>;
  }): Promise<EncodedCapture & {capturedAt:number;region:PreviewPixelRegion}>;
}
export function requireExactPreviewForCapture(current: {
  sourceRevision:string; previewRevision?:string; pendingSrcChanges:boolean;
  pageFreshnessUnknown:boolean;
}, expectedPreviewRevision?:unknown): string {
  if (current.pageFreshnessUnknown || !current.previewRevision ||
      current.pendingSrcChanges || current.sourceRevision !== current.previewRevision)
    throw new BrowserError('STALE_REVISION',
      'PreviewRevision is not a verified match for the current native SourceRevision.');
  if (expectedPreviewRevision!==undefined && expectedPreviewRevision!==current.previewRevision)
    throw new BrowserError('STALE_REVISION','Requested PreviewRevision differs from the active preview.');
  return current.previewRevision;
}
interface Diagnostic {
  sequence: number;
  channel: string;
  content: string;
  bytes: number;
}
export const CAPTURE_UNAVAILABLE = 'No document-bound Firefox pixel capture port is available in this controller.';

export class DevelopmentPreview {
  readonly preview: PreviewAdapter;
  private diagnostics: Diagnostic[] = [];
  private epoch = 0;
  private sequence = 0;
  private dropped = 0;
  private collectorDropped = 0;
  private retainedBytes = 0;
  private readonly previousDiagnostics = new Map<string, string[]>();
  constructor(page: unknown, private readonly document: Document,
    revision: () => Promise<string>,
    private readonly capturePort?: PreviewCapturePort) {
    const frame = () => document.querySelector<HTMLIFrameElement>('#outputIframeEl');
    this.preview = new PreviewAdapter({frame,revision,
      bridge:createNativePreviewBridge(page,{host:document.defaultView!,frame,revision}),
      requireDocumentProof:true,
    });
  }
  dispose() { this.preview.dispose(); }
  private observeEpoch() {
    const epoch = this.preview.currentEpoch();
    if (this.epoch !== epoch) {
      this.epoch = epoch;
      this.sequence = 0;
      this.dropped = 0;
      this.collectorDropped = 0;
      this.retainedBytes = 0;
      this.diagnostics = [];
      this.previousDiagnostics.clear();
    }
    return epoch;
  }
  private record(result: Record<string,unknown>) {
    this.observeEpoch();
    if (Number.isSafeInteger(result.diagnosticsDropped) && Number(result.diagnosticsDropped)>=0)
      this.collectorDropped=Math.max(this.collectorDropped,Number(result.diagnosticsDropped));
    for (const channel of ['consoleOutput','perchanceErrors','syntaxErrors','warnings']) {
      const input = result[channel];
      if (!Array.isArray(input)) continue;
      const rows = input.flatMap(entry => {
        const encoded = projectDiagnosticEntry(entry);
        if (encoded === undefined) { this.dropped++; return []; }
        // Keep structured diagnostic fields while independently redacting at ring admission.
        return [typeof entry === 'string' ? JSON.parse(encoded) as string : encoded];
      });
      const prior = this.previousDiagnostics.get(channel) ?? [];
      let overlap = Math.min(prior.length, rows.length);
      while (overlap && !rows.slice(0, overlap).every((row, i) => row === prior[prior.length-overlap+i])) overlap--;
      this.previousDiagnostics.set(channel, rows);
      for (const content of rows.slice(overlap)) {
        // Account for entry metadata and JSON escaping, not just raw text.
        const sequence=++this.sequence;
        const bytes=utf8.encode(JSON.stringify({sequence,channel,content})).length+32;
        if (bytes>4096) { this.dropped++; continue; }
        this.diagnostics.push({sequence,channel,content,bytes});
        this.retainedBytes += bytes;
        while (this.diagnostics.length > 1000 || this.retainedBytes > 262_144) {
          this.retainedBytes -= this.diagnostics.shift()!.bytes;
          this.dropped++;
        }
      }
    }
  }
  async run(name: BrowserToolV2, args: Record<string,unknown>, context: DevelopmentContext, scope: FilesystemCallScope, stepIndex?: number) {
    await context.assertCurrent();
    const initialEpoch = this.observeEpoch();
    if (name==='capture_page_image') {
      if (!this.capturePort) throw new BrowserError('UNSUPPORTED_INTERFACE',CAPTURE_UNAVAILABLE);
      if (!context.envelope.permissions.includes('CAPTURE_PREVIEW') || !context.envelope.permissions.includes('PREVIEW_CONTROL'))
        throw new BrowserError('REVOKED','Preview screenshot Grant is unavailable.');
      const capture=browserToolSchemas.capture_page_image.safeParse(args);
      if(!capture.success)
        throw new BrowserError('INVALID_INPUT','Capture format or quality is invalid.');
      const {format='png',maxWidth,maxHeight,expectedPreviewRevision}=capture.data;
      const quality='quality' in capture.data?capture.data.quality:undefined;
      const before = await this.preview.freshness();
      const sourceRevision = (await context.vfs.adapter.snapshot()).revision;
      if (sourceRevision !== before.sourceRevision)
        throw new BrowserError('STALE_REVISION','Native source changed before screenshot admission.');
      const previewRevision = requireExactPreviewForCapture(before,expectedPreviewRevision);
      const previewEpoch = this.preview.currentEpoch();
      if (previewEpoch !== initialEpoch)
        throw new BrowserError('STALE_EPOCH','Preview iframe changed before screenshot admission.');
      const frame = this.document.querySelector<HTMLIFrameElement>('#outputIframeEl');
      if (!frame) throw new BrowserError('CAPTURE_DENIED','Current output iframe is missing.');
      const identity = await context.vfs.adapter.identity();
      const maxDimension: 1024 | 2048 =
        Math.max(maxWidth??1024,maxHeight??1024)>1024 ? 2048 : 1024;
      const e=context.envelope;
      const scope:CaptureScope={
        target:e.target,workspaceId:e.workspaceId,connectorId:e.connectorId,grantId:e.grantId,
        assignmentGeneration:e.assignmentGeneration,bindingGeneration:e.bindingGeneration,bindingRevision:e.bindingRevision,
        permissionRevision:e.permissionRevision,policyRevision:e.policyRevision,epoch:e.epoch,
        tabInstanceId:e.tabInstanceId,operationId:e.operationId,generatorId:identity.generatorId,draftId:identity.draftId,
        sourceRevision,previewRevision,previewEpoch,deadlineMs:e.deadlineMs,
      };
      const proofDigest=await digest(capturePermitPayload(scope,maxDimension));
      const permit=await context.permit('capture',proofDigest,{capture:{scope,maxDimension}});
      await context.assertCurrent();
      if (context.signal.aborted) throw new BrowserError('CANCELLED','Screenshot request was cancelled.');
      const captureAuthority=permit?{sequence:permit.captureSequence,expiresAt:permit.expiresAt}:undefined;
      permit?.consume('capture');
      const pixels=await this.capturePort.capture({
        envelope:context.envelope,identity,frame,document:this.document,
        sourceRevision,previewRevision,previewEpoch,
        maxDimension,maxWidth,maxHeight,format,quality,signal:context.signal,captureAuthority,
        verifyCurrent: async () => {
          await context.assertCurrent();
          if (context.signal.aborted)
            throw new BrowserError('CANCELLED','Screenshot Grant revalidation was cancelled.');
          permit?.assertCurrent('capture');
          const latest=await this.preview.freshness();
          const native=await context.vfs.adapter.identity();
          if (this.preview.currentEpoch()!==previewEpoch ||
            this.document.querySelector('#outputIframeEl')!==frame ||
            (await context.vfs.adapter.snapshot()).revision!==sourceRevision ||
            native.generatorId!==identity.generatorId ||
            native.draftId!==identity.draftId ||
            requireExactPreviewForCapture(latest)!==previewRevision)
            throw new BrowserError('STALE_REVISION',
              'Native SourceRevision or PreviewRevision changed during screenshot.');
          permit?.assertCurrent('capture');
        },
      });
      // Retain no pixels if any external authorization, native identity,
      // original frame or source/preview generation changed during capture.
      await context.assertCurrent();
      if (context.signal.aborted) throw new BrowserError('CANCELLED','Screenshot was cancelled.');
      permit?.assertCurrent('capture');
      const after=await this.preview.freshness();
      if (this.preview.currentEpoch()!==previewEpoch ||
          this.document.querySelector('#outputIframeEl')!==frame ||
          (await context.vfs.adapter.snapshot()).revision!==sourceRevision ||
          (await context.vfs.adapter.identity()).generatorId!==identity.generatorId ||
          (await context.vfs.adapter.identity()).draftId!==identity.draftId ||
          requireExactPreviewForCapture(after)!==previewRevision)
        throw new BrowserError('STALE_EPOCH',
          'Preview or native generator changed during screenshot; pixels discarded.');
      // The background verifies the same acquisition before and after the pixels.
      permit?.assertCurrent('capture');
      await context.assertCurrent();
      permit?.assertCurrent('capture');
      const publication=await this.preview.freshness();
      if (this.preview.currentEpoch()!==previewEpoch ||
          this.document.querySelector('#outputIframeEl')!==frame ||
          (await context.vfs.adapter.snapshot()).revision!==sourceRevision ||
          (await context.vfs.adapter.identity()).generatorId!==identity.generatorId ||
          (await context.vfs.adapter.identity()).draftId!==identity.draftId ||
          requireExactPreviewForCapture(publication)!==previewRevision)
        throw new BrowserError('STALE_REVISION',
          'Source or preview changed during post-capture Grant validation; pixels discarded.');
      if (context.signal.aborted)
        throw new BrowserError('CANCELLED','Screenshot was cancelled during Grant validation.');
      permit?.assertCurrent('capture');
      if (!pixels || pixels.content?.length!==1 ||
          pixels.content[0]?.type!=='image' ||
          pixels.content[0].mimeType!==('image/'+format) ||
          typeof pixels.content[0].data!=='string' ||
          typeof pixels.sha256!=='string' ||
          !Number.isInteger(pixels.byteLength) || pixels.byteLength<1 ||
          pixels.byteLength>1024*1024 || !Number.isSafeInteger(pixels.capturedAt) ||
          pixels.capturedAt>Date.now()||!pixels.region||pixels.width!==pixels.region.width||pixels.height!==pixels.region.height)
        throw new BrowserError('INVALID_IMAGE','Extension screenshot result failed validation.');
      return {content:pixels.content,sha256:pixels.sha256,
        byteLength:pixels.byteLength,width:pixels.width,height:pixels.height,
        target:e.target,capturedAt:pixels.capturedAt,format,mimeType:pixels.content[0].mimeType,
        logicalViewport:{width:pixels.region.logicalWidth,height:pixels.region.logicalHeight},
        devicePixelRatio:pixels.region.dpr,displayScale:pixels.region.displayScale,
        previewFreshness:'FRESH',sourceRevision,previewRevision,previewEpoch};
    }
    if (name==='preview_diagnostics') {
      const cursor = args.cursor as {previewEpoch:number;lastSequence:number} | undefined;
      if ((args.previewEpoch !== undefined && args.previewEpoch !== initialEpoch) ||
          (cursor && cursor.previewEpoch !== initialEpoch))
        throw new BrowserError('STALE_EPOCH','Preview document changed. Restart diagnostics with the current epoch.');

      if (cursor && cursor.lastSequence>this.sequence)
        throw new BrowserError('INVALID_INPUT','Diagnostics cursor is ahead of the current preview sequence.');
      const remaining=Math.min(10_000,context.envelope.deadlineMs-Date.now());
      if (remaining<1) throw new BrowserError('TIMEOUT','Diagnostics deadline expired.');
      const signal=AbortSignal.any([context.signal,AbortSignal.timeout(remaining)]);
      const assertCurrent=async()=>{
        await context.assertCurrent();
        if (signal.aborted) throw new BrowserError(signal.reason?.name==='TimeoutError'?'TIMEOUT':'CANCELLED','Diagnostics observation ended.');
        if (this.observeEpoch()!==initialEpoch) throw new BrowserError('STALE_EPOCH','Preview document changed while collecting diagnostics.');
      };
      await assertCurrent();
      let receipt:Record<string,unknown>;
      try {
        receipt=await this.preview.call(name,{timeoutMs:remaining},{
          signal,assertCurrent,onDispatch:()=>undefined,
        }) as Record<string,unknown>;
      } catch (error) {
        // This fixed native read is not an externally visible mutation.
        if (error instanceof ExecutionError) throw new ExecutionError(error.code,error.message);
        throw error;
      }
      await assertCurrent();
      this.record(receipt);
      const entries:Diagnostic[]=[];
      let bytes=0;
      for (const entry of this.diagnostics) {
        if (entry.sequence<=(cursor?.lastSequence??0)) continue;
        if (entries.length>=Number(args.limit??100) || bytes+entry.bytes>192*1024) break;
        entries.push(entry);bytes+=entry.bytes;
      }
      const expected=(cursor?.lastSequence??0)+1;
      const gap=entries.some((entry,i)=>entry.sequence!==(i===0?expected:entries[i-1]!.sequence+1)) ||
        (!entries.length && expected<=this.sequence);
      return {previewEpoch:this.epoch,entries,dropped:Math.min(Number.MAX_SAFE_INTEGER,this.dropped+this.collectorDropped),capabilities:this.preview.availability(),
        diagnosticsAvailability:receipt.diagnosticsAvailability,diagnosticScope:receipt.diagnosticScope,
        diagnosticChannels:receipt.diagnosticChannels,sourceRevision:receipt.sourceRevision,
        previewRevision:receipt.previewRevision,pendingSrcChanges:receipt.pendingSrcChanges,
        pageFreshnessUnknown:receipt.pageFreshnessUnknown,gap,
        nextCursor:{previewEpoch:this.epoch,lastSequence:entries.at(-1)?.sequence??this.sequence}};
    }
    const expected = await context.vfs.adapter.snapshot();
    if (name==='page_refresh' && args.intendedSourceRevision!==undefined && args.intendedSourceRevision!==expected.revision)
      throw new BrowserError('STALE_REVISION','The intended source changed before refresh.');
    const freshness = name === 'page_eval' ? await this.preview.freshness() : null;
    if (freshness?.pageFreshnessUnknown)
      throw new BrowserError('STALE_REVISION', 'No applied PreviewRevision is verified. Refresh explicitly before evaluation.');
    if (freshness?.pendingSrcChanges && args.requireFresh !== false)
      throw new BrowserError('STALE_REVISION', 'Preview source is stale. Refresh or explicitly request observed stale evaluation.');
    const defaultTimeout = name === 'set_viewport_size' ? 5_000 : 30_000;
    const timeout = Math.min(typeof args.timeoutMs === 'number' ? args.timeoutMs : defaultTimeout,
      context.envelope.deadlineMs - Date.now());
    if (timeout < 1) throw new BrowserError('TIMEOUT', 'Operation expired before preview dispatch.');
    const signal = AbortSignal.any([context.signal, AbortSignal.timeout(timeout)]);
    const assertActive = async () => {
      await context.assertCurrent();
      if (signal.aborted) {
        const timedOut = signal.reason?.name === 'TimeoutError' || signal.reason?.code === 'TIMEOUT';
        throw new BrowserError(timedOut ? 'TIMEOUT' : 'CANCELLED', 'Preview operation ended before the next effect.');
      }
    };
    let callArgs = args;
    if (name==='page_eval' && typeof args.path==='string') {
      const fs = new FilesystemV2(context.vfs);
      const selected = await fs.read({files:[{path:args.path}]},scope);
      const result = selected.files[0];
      if (!result || !('content' in result) || result.next)
        throw new BrowserError('INVALID_INPUT','Preview code path requires a complete bounded UTF-8 file.');
      callArgs = {...args,path:undefined,js:result.content};
    }
    const resultPath = typeof args.resultPath === 'string' ? args.resultPath : undefined;
    const writePrivate = !context.envelope.permissions.includes('READ_SOURCE') && resultPath?.startsWith('scratch/')
      ? context.vfs.store.writePrivate?.bind(context.vfs.store) : undefined;
    const privateKey = writePrivate && context.vfs.scope
      ? context.vfs.scope.epochPrefix + ':operation:' + context.envelope.operationId : null;
    if (writePrivate && !privateKey)
      throw new BrowserError('SCOPE_DENIED', 'Exact Binding required for restricted preview publication.');
    const local = !writePrivate && resultPath?.startsWith('scratch/') ? await context.vfs.localView() : null;
    const destinationDigest = resultPath?.startsWith('src/') && expected.files[resultPath]
      ? await digest(expected.files[resultPath]!)
      : local?.files.find(file => file.path === resultPath)?.sha256;
    const inputDigest = await digest(JSON.stringify([name,callArgs,expected.revision,initialEpoch]));
    const preview=context.envelope.previewIntentVersion===1?{
      intentDigest:await digest(previewEffectIntentPayload({target:context.envelope.target,stepIndex},name,args)),
      invocationDigest:inputDigest,sourceRevision:expected.revision,previewEpoch:initialEpoch,
    }:undefined;
    const permit=preview?await context.permit('preview-effect',
      await digest(previewEffectExecutionPayload(context.envelope,stepIndex??0,preview)),{preview}):
      await context.permit('preview-effect',inputDigest);
    let privateToken: string | null = null;
    let publicationStarted = false;
    if (writePrivate && privateKey) {
      const preflight = await writePrivate(privateKey, {
        action: 'preflight', tool: 'page_eval', args: context.envelope.args,
        ...(stepIndex === undefined ? {} : { stepIndex }),
      }) as { token?: unknown } | null;
      if (!isCanonicalUuid(preflight?.token,4))
        throw new BrowserError('STORAGE_CORRUPT', 'Restricted preview token is invalid.');
      privateToken = preflight.token;
    }
    const dispatched=new Set<'reload'|'evaluate'|'viewport'>();
    let dispatchEpoch=initialEpoch,refreshVerified=false;
    let result: Record<string,unknown>;
    try {
      try {
        result = await this.preview.call(name,{...callArgs,timeoutMs:timeout,resultPath:undefined},{
          signal,
          assertCurrent: async () => {
            await assertActive();
            permit?.assertCurrent('preview-effect');
            if ((await context.vfs.adapter.snapshot()).revision !== expected.revision)
              throw new BrowserError('STALE_REVISION','Native draft changed before preview dispatch.');
            await assertActive();
            permit?.assertCurrent('preview-effect');
            if (dispatchEpoch!==this.observeEpoch())
              throw new BrowserError('STALE_EPOCH','Preview document changed before dispatch.');
          },
          onDispatch: effect => {
            if(dispatchEpoch!==this.observeEpoch())
              throw new BrowserError('STALE_EPOCH','Preview document changed before invocation.');
            const allowed=effect==='reload'?name==='page_refresh':
              effect==='evaluate'?name==='page_eval':
              name==='set_viewport_size'||refreshVerified;
            if(!allowed||dispatched.has(effect))
              throw new BrowserError('SCOPE_DENIED','The preview effect is outside the original invocation.');
            if(dispatched.size)permit?.assertCurrent('preview-effect');
            else permit?.consume('preview-effect');
            dispatched.add(effect);
          },
          onRefreshVerified: epoch => {
            if(!dispatched.has('reload')||refreshVerified||epoch!==this.observeEpoch())
              throw new BrowserError('STALE_EPOCH','The verified reload does not identify the current preview document.');
            dispatchEpoch=epoch;
            refreshVerified=true;
          },
        }) as Record<string,unknown>;
      } catch (error) {
        if (!dispatched.size) {
          if (error instanceof ExecutionError && error.effectState !== 'NONE')
            throw new ExecutionError(error.code,error.message);
          throw error;
        }
        if (error instanceof ExecutionError && error.effectState!=='NONE') throw error;
        if (refreshVerified&&!dispatched.has('viewport'))
          throw new ExecutionError('PARTIAL_EFFECT','The preview reload verified before viewport restoration could run.','PARTIAL');
        throw new ExecutionError('EFFECT_UNKNOWN','Preview call requires read-only reconciliation.','UNKNOWN');
      }
      this.record(result);
      if (resultPath) {
        try {
          const payload = typeof result.result==='string' ? /^data:[^;,]*(;base64)?,(.*)$/s.exec(result.result) : null;
          if (!payload || payload[2]!.length > 1_400_000)
            throw new BrowserError('INVALID_INPUT','Preview did not return a bounded data URL.');
          const encoded = payload[1] ? payload[2]! : bytesToBase64(utf8.encode(decodeURIComponent(payload[2]!)));
          const assertResultCurrent = async () => {
            await assertActive();
            if (dispatchEpoch !== this.observeEpoch())
              throw new BrowserError('STALE_EPOCH', 'Preview document changed before result publication.');
          };
          await assertResultCurrent();
          if (writePrivate && privateKey && privateToken) {
            await publishViaRestrictedChannel({
              channel: writePrivate, key: privateKey, token: privateToken, context, versionOrTool: 'page_eval',
              writes: [{ path: resultPath, bytes: base64ToBytes(encoded) }], beforeNative: null,
              prestageLocalWrite:context.supportsRestrictedLocalPrestage,
              assertCurrent: assertResultCurrent, onStartPublication: () => { publicationStarted = true; },
            });
            result = {...result, savedTo: resultPath};
          } else {
            const publication = await new FilesystemV2(context.vfs).publishWrites({
              ...(local ? {expectedLocalRevision: local.revision.value} : {expectedSourceRevision: expected.revision}),
              files: [{path:resultPath, encoding:'base64', content:encoded,
                ...(destinationDigest ? {ifSha256:destinationDigest} : {ifAbsent:true})}],
            }, {...scope, assertCurrent: assertResultCurrent});
            if (publication.status !== 'SUCCEEDED')
              throw new BrowserError('EFFECT_UNKNOWN', 'Preview result publication requires reconciliation.');
            const observed = 'sourceRevision' in publication ? publication.sourceRevision : undefined;
            result = {...result, savedTo: resultPath,
              ...(observed?.verified ? {sourceRevision: observed.value} : {})};
          }
        } catch {
          throw new ExecutionError('PARTIAL_EFFECT','Preview ran but result file publication did not verify.','PARTIAL');
        }
      }
    } finally {
      if (writePrivate && privateKey && privateToken && !publicationStarted)
        await writePrivate(privateKey, { action: 'abort', token: privateToken }).catch(() => undefined);
    }
    const previewFreshness = !result.previewRevision ? 'UNKNOWN'
      : result.previewRevision === result.sourceRevision ? 'FRESH' : 'STALE';
    return {...result, previewEpoch:this.epoch, ...(freshness ? {previewFreshness} : {})};
  }
}
