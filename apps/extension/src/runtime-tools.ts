import { DevelopmentPreview, type PreviewCapturePort } from './development-preview.js';
import { developmentInfo, saveDevelopment } from './development-save.js';
import { executeDevelopment, type DevelopmentContext } from './development-v2.js';
import { createComputeWorkerClient, ExecutionError, type ComputeWorkerLike } from "./compute.js";
import { BrowserError, type KeyValueStore } from "./native-types.js";
import type { CapabilityObservation } from '../../../packages/contracts/src/target.js';
import type { VirtualFileSystem } from './vfs.js';
import type { AdditionalTools } from "./controller.js";
declare const __COMPUTE_WORKER_SOURCE__: string;
const NON_FAILURE_ERROR_CODES = new Set([
  'SCOPE_DENIED',
  'INVALID_INPUT',
  'APPROVAL_REQUIRED',
  'CANCELLED',
  'STALE_REVISION',
  'NATIVE_CONFLICT',
  'BINDING_MISMATCH',
  'STALE_EPOCH',
  'REVOKED',
  'TAB_BUSY',
]);
/** Context stays in the controller closure. Agent code receives only bounded serialized broker values. */
export class RuntimeTools implements AdditionalTools {
  private developmentPreviews = new Map<string, DevelopmentPreview>();
  private compute: ReturnType<typeof createComputeWorkerClient>;
  private readonly developmentProofs=new WeakMap<VirtualFileSystem,Partial<Record<'compute'|'capture'|'preview',{at:number;state:'READY'|'TEMPORARY_FAILURE'|'NOT_SUPPORTED';epoch?:number}>>>();
  private readonly previewOutcomes: { at: number; tool: string; durationMs: number; code: string; outcome: 'ok' | 'error' }[] = [];
  diagnostics() {
    return { previewEvents: this.previewOutcomes.map((event) => ({ ...event })) };
  }
  private recordPreview(event: { at: number; tool: string; durationMs: number; code: string; outcome: 'ok' | 'error' }) {
    this.previewOutcomes.push(event);
    if (this.previewOutcomes.length > 50) this.previewOutcomes.splice(0, this.previewOutcomes.length - 50);
  }
  constructor(
    private page: unknown,
    _store: KeyValueStore,
    private doc: Document = document,
    workerSource = __COMPUTE_WORKER_SOURCE__,
    private readonly capturePort?: PreviewCapturePort,
    createWorker?: (source:string) => ComputeWorkerLike,
  ) {
    this.compute = createComputeWorkerClient(workerSource,createWorker);
  }
  async callDevelopment(context: DevelopmentContext): Promise<unknown> {
    const proofs=this.developmentProofs.get(context.vfs)??{};
    this.developmentProofs.set(context.vfs,proofs);
    try {
      const outcome=await executeDevelopment({...context, additional: async (name,args,scope,stepIndex,action) => {
      if (name==='generator_info') return developmentInfo(args,action);
      if (name==='save_generator') return saveDevelopment(args,action);
      const key = context.vfs.prefix;
      let preview = this.developmentPreviews.get(key);
      if (!preview) {
        preview = new DevelopmentPreview(this.page,this.doc,
          async ()=>(await context.vfs.adapter.snapshot()).revision,
          this.capturePort);
        this.developmentPreviews.set(key,preview);
      }
      const started=Date.now();
      const elapsedStart=performance.now();
      try {
        const result=await preview.run(name,args,action,scope,stepIndex);
        this.recordPreview({at:started,tool:name,durationMs:Math.max(0,Math.round(performance.now()-elapsedStart)),code:'OK',outcome:'ok'});
        if(name==='capture_page_image')proofs.capture={at:performance.now(),state:'READY',epoch:preview.preview.currentEpoch()};
        if(name==='page_refresh'||name==='page_eval'||name==='set_viewport_size')
          proofs.preview={at:performance.now(),state:'READY',epoch:preview.preview.currentEpoch()};
        return result;
      } catch(error) {
        const code=error instanceof BrowserError||error instanceof ExecutionError
          ? (/^[A-Z][A-Z0-9_]{0,47}$/.test(error.code)?error.code:'PREVIEW_FAILED'):'PREVIEW_FAILED';
        this.recordPreview({at:started,tool:name,durationMs:Math.max(0,Math.round(performance.now()-elapsedStart)),code,outcome:'error'});
        if(name==='capture_page_image'&&(code==='UNSUPPORTED_INTERFACE'||!NON_FAILURE_ERROR_CODES.has(code)))
          proofs.capture={at:performance.now(),state:code==='UNSUPPORTED_INTERFACE'?'NOT_SUPPORTED':'TEMPORARY_FAILURE',epoch:preview.preview.currentEpoch()};
        if((name==='page_refresh'||name==='page_eval'||name==='set_viewport_size')&&(code==='UNSUPPORTED_INTERFACE'||!NON_FAILURE_ERROR_CODES.has(code)))
          proofs.preview={at:performance.now(),state:code==='UNSUPPORTED_INTERFACE'?'NOT_SUPPORTED':'TEMPORARY_FAILURE',epoch:preview.preview.currentEpoch()};
        throw error;
      }
    }},this.compute);
      if(context.envelope.tool==='execute_js')proofs.compute={at:performance.now(),state:'READY'};
      return outcome;
    }catch(error){
      const code=error instanceof BrowserError||error instanceof ExecutionError?error.code:'CAPTURE_OR_COMPUTE_FAILED';
      if(context.envelope.tool==='execute_js'&&(code==='UNSUPPORTED_INTERFACE'||!NON_FAILURE_ERROR_CODES.has(code)))
        proofs.compute={at:performance.now(),state:code==='UNSUPPORTED_INTERFACE'?'NOT_SUPPORTED':'TEMPORARY_FAILURE'};
      throw error;
    }
  }
  developmentCapabilities(vfs:VirtualFileSystem):Pick<CapabilityObservation,'preview'|'capture'|'compute'>{
    const proof=this.developmentProofs.get(vfs);
    const preview=this.developmentPreviews.get(vfs.prefix);
    const frame=this.doc.querySelector('#outputIframeEl');
    const currentEpoch=preview?.preview.currentEpoch();
    const observed=(key:'preview'|'capture'|'compute')=>{
      const value=proof?.[key];
      return value&&performance.now()-value.at<120_000&&(key==='compute'||value.epoch===currentEpoch)?value.state:'UNQUALIFIED';
    };
    return {
      preview:frame?observed('preview'):proof?.preview?.state==='NOT_SUPPORTED'?'NOT_SUPPORTED':'TEMPORARY_FAILURE',
      capture:!this.capturePort?'NOT_SUPPORTED':frame?observed('capture'):proof?.capture?.state==='NOT_SUPPORTED'?'NOT_SUPPORTED':'TEMPORARY_FAILURE',
      compute:observed('compute'),
    };
  }
  dispose():void {
    for(const preview of this.developmentPreviews.values())preview.dispose();
    this.developmentPreviews.clear();
  }
}
