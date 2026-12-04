import { newQuickJSWASMModuleFromVariant, type QuickJSRuntime, type QuickJSHandle, type QuickJSDeferredPromise } from 'quickjs-emscripten-core';
import { MAX_SCOPED_SCRIPT_CODE_UNITS, MAX_SCOPED_SCRIPT_UTF8_BYTES, moduleSpecifierPattern } from '../../../packages/contracts/src/compute.js';
import { assertNoFilePathConflicts, assertNoPathCollisions, canonicalPath, pathMatchesRules } from '../../../packages/contracts/src/paths.js';
import { captureElapsedDeadline, isWellFormedUnicode } from '../../../packages/contracts/src/canonical-operation.js';
import { isCanonicalUuid } from '../../../packages/contracts/src/uuid.js';
import { ToolError } from '../../../packages/contracts/src/errors.js';
import { BrowserError, isUint8Array } from './native-types.js';
import { newComputeContext, quickJSHeapExhausted, quickJSVariant } from './quickjs-engine.js';

export interface ComputeWrite { path: string; bytes: Uint8Array | null }
export interface ComputeFileBroker {
  revision(): Promise<string>;
  read(path: string): Promise<Uint8Array>;
  list(): Promise<string[]>;
  writeBatch(writes: ComputeWrite[], expectedRevision: string): Promise<{ revision: string }>;
}
export interface ComputeToolBroker {
  call(name: string, args: Record<string, unknown>, context: { signal: AbortSignal; deadline: number }): Promise<unknown>;
}
interface ComputeFileAccess {
  readonly read: readonly string[];
  readonly write: readonly string[];
  readonly maxReads: number;
  readonly maxWrites: number;
}
export interface ComputeOptions {
  js: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  files: ComputeFileBroker;
  fileAccess?: ComputeFileAccess;
  tools?: ComputeToolBroker;
  /** Only already inspected, version-pinned modules. No ambient module networking. */
  modules?: Readonly<Record<string, string>>;
  memoryLimitBytes?: number;
  maxReadBytes?: number;
  maxStagedBytes?: number;
}
export interface ComputeEffect { kind: 'files' | 'tool'; paths?: string[]; tool?: string; revision?: string; outcome: 'verified' | 'unknown' }
export interface ComputeResult { result: unknown; consoleOutput: string[]; filesWritten: string[]; effects: ComputeEffect[] }
export class ExecutionError extends Error {
  constructor(public readonly code: string, message: string, public readonly effectState: 'NONE' | 'PARTIAL' | 'UNKNOWN' = 'NONE', public readonly effects: ComputeEffect[] = []) { super(message); this.name = 'ExecutionError'; }
}
const MAX_MESSAGE_BYTES = 262_144;
const MAX_FILE_BYTES = 16 * 1024 * 1024;
const COMPUTE_FRAME_BYTES = 192 * 1024;
const MAX_CONSOLE_BYTES = 64 * 1024;
const V2_OUTPUT_BYTES = 192 * 1024;
const MAX_BROKER_CALLS = 1000;
const CHILD_TOOLS = new Set(['page_eval', 'page_refresh', 'fetch_url', 'set_viewport_size', 'read', 'write', 'edit', 'patch', 'glob', 'grep', 'list_files', 'rename_file', 'delete_file', 'save_b64_file', 'read_b64_file']);
const SCOPED_FILE_METHODS=new Set(['readTextFile','readFile','writeTextFile','writeFile','deleteFile','list']);
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
let modulePromise: ReturnType<typeof newQuickJSWASMModuleFromVariant> | undefined;
function validComputeSource(source: unknown, scoped: boolean): source is string {
  return typeof source === 'string' && source.length<=MAX_MESSAGE_BYTES &&
    (!scoped || source.length > 0 && source.length <= MAX_SCOPED_SCRIPT_CODE_UNITS) &&
    isWellFormedUnicode(source) && textEncoder.encode(source).byteLength <= (scoped ? MAX_SCOPED_SCRIPT_UTF8_BYTES : MAX_MESSAGE_BYTES);
}
function computeSources(js:string,modules:Readonly<Record<string,string>>,scoped:boolean){
  const entries=Object.entries(modules);
  if(entries.length>(scoped?16:32)||entries.some(([name,source])=>!moduleSpecifierPattern.test(name)||
    typeof source!=='string'||source.length>MAX_MESSAGE_BYTES||!isWellFormedUnicode(source)))
    throw new ExecutionError('INVALID_INPUT','Compute modules must be explicit, version-pinned, and bounded.');
  const pins=entries.map(([name,source])=>({name,bytes:textEncoder.encode(source)}));
  if(pins.some(pin=>pin.bytes.byteLength>MAX_MESSAGE_BYTES)||
    scoped&&pins.reduce((total,pin)=>total+pin.bytes.byteLength,0)>512*1024)
    throw new ExecutionError('INVALID_INPUT','Compute modules exceed their pinned byte budget.');
  return [{name:null,bytes:textEncoder.encode(js)},...pins];
}
function path(value: unknown, write = false): string {
  if(typeof value!=='string')throw new ExecutionError('PATH_DENIED','Use a canonical Workspace path.');
  try{return canonicalPath(value,{write});}
  catch(error){if(error instanceof ToolError)throw new ExecutionError(error.code,error.message);throw error;}
}
function json(value: unknown): string {
  const result = JSON.stringify(value);
  if (result === undefined) return 'null';
  if (textEncoder.encode(result).byteLength > MAX_MESSAGE_BYTES) throw new ExecutionError('LIMIT_EXCEEDED', 'Compute message exceeds 256 KiB.');
  return result;
}
function parseComputeJson(raw: string, context: string): unknown {
  try {
    return JSON.parse(raw, (key, val) => {
      if (key === '__proto__' || (key === 'constructor' && val !== null && typeof val === 'object'))
        throw new ExecutionError('INVALID_INPUT', `${context} contains a forbidden property name.`);
      return val;
    });
  } catch (error) {
    if (error instanceof ExecutionError) throw error;
    throw new ExecutionError('INVALID_INPUT', `${context} is not valid JSON.`);
  }
}

function knownNoEffect(error: unknown): boolean {
  if(error instanceof ExecutionError)return error.effectState==='NONE';
  return (error instanceof BrowserError||error instanceof ToolError)&&
    ['STALE_REVISION', 'SCOPE_DENIED', 'PATH_DENIED', 'INVALID_INPUT', 'LIMIT_EXCEEDED', 'TAB_BUSY', 'BINDING_MISMATCH', 'STALE_EPOCH', 'TAB_OFFLINE', 'UNSUPPORTED_INTERFACE'].includes(error.code);
}
function safeError(error: unknown, effectCapable = false): {
  code: string; message: string; effectState: ExecutionError['effectState'];
} {
  if (error instanceof ExecutionError)
    return {code:error.code, message:error.message.slice(0, 500), effectState:error.effectState};
  const code = error instanceof BrowserError || error instanceof ToolError ? error.code : 'PROVIDER_REJECTED';
  const effectState = code === 'PARTIAL_EFFECT' ? 'PARTIAL' : code === 'EFFECT_UNKNOWN' ||
    effectCapable && !knownNoEffect(error) ? 'UNKNOWN' : 'NONE';
  return {code, message:'The bounded Workspace broker rejected this operation.', effectState};
}
function bytes(value: unknown): Uint8Array {
  if (!Array.isArray(value) || value.length > MAX_MESSAGE_BYTES || value.some(x => !Number.isInteger(x) || x < 0 || x > 255)) throw new ExecutionError('INVALID_INPUT', 'File bytes must be an array of integers from 0 to 255.');
  return Uint8Array.from(value as number[]);
}
function readByteLimit(options:Pick<ComputeOptions,'fileAccess'|'maxReadBytes'>):number {
  const maximum=options.fileAccess?MAX_FILE_BYTES:MAX_MESSAGE_BYTES;
  const limit=options.maxReadBytes??maximum;
  if(!Number.isSafeInteger(limit)||limit<1||limit>maximum)
    throw new ExecutionError('INVALID_INPUT','Compute view exceeds its declared byte limit.');
  return limit;
}
class ComputeReadView {
  private readonly sizes=new Map<string,number>();
  private total=0;
  constructor(private readonly limit:number,private readonly aggregate:boolean){}
  observe(path:string,value:unknown):Uint8Array {
    if(!isUint8Array(value))throw new ExecutionError('INVALID_INPUT','Host file bytes are malformed.');
    const bytes=value.byteLength,old=this.sizes.get(path);
    if(old!==undefined&&old!==bytes)throw new ExecutionError('STALE_REVISION','The selected source size changed during computation.');
    if(bytes>this.limit||(this.aggregate&&old===undefined&&this.total+bytes>this.limit))
      throw new ExecutionError('LIMIT_EXCEEDED','Guest read exceeds its view byte budget.');
    if(old===undefined){this.sizes.set(path,bytes);this.total+=bytes;}
    return value;
  }
}
class ComputeByteStream {
  readonly value:Uint8Array;
  private offset=0;
  constructor(total:unknown,limit:number){
    if(typeof total!=='number'||!Number.isSafeInteger(total)||total<0||total>limit)
      throw new ExecutionError('LIMIT_EXCEEDED','Compute byte stream exceeds its declared bound.');
    this.value=new Uint8Array(total);
  }
  get complete():boolean{return this.offset===this.value.byteLength;}
  append(offset:unknown,part:unknown):void {
    if(offset!==this.offset||!isUint8Array(part)||
      part.byteLength!==Math.min(COMPUTE_FRAME_BYTES,this.value.byteLength-this.offset)||part.byteLength===0)
      throw new ExecutionError('INVALID_INPUT','Compute byte frame does not match the original stream.');
    this.value.set(part,this.offset);
    this.offset+=part.byteLength;
  }
}
function sendComputeFrames(value:Uint8Array,send:(offset:number,part:Uint8Array,last:boolean)=>void):void {
  for(let offset=0;offset<value.byteLength;offset+=COMPUTE_FRAME_BYTES){
    const end=Math.min(offset+COMPUTE_FRAME_BYTES,value.byteLength);
    send(offset,Uint8Array.from(value.subarray(offset,end)),end===value.byteLength);
  }
}
function stagedByteLimit(options:Pick<ComputeOptions,'maxStagedBytes'>):number {
  const limit=options.maxStagedBytes??2*1024*1024;
  if(!Number.isSafeInteger(limit)||limit<1||limit>MAX_FILE_BYTES)
    throw new ExecutionError('INVALID_INPUT','Compute staging budget must be 1 byte–16 MiB.');
  return limit;
}
function declaredWriteTransfer(id:number,args:unknown[],access:ComputeFileAccess|undefined,limit:number) {
  if(args.length!==2||!Array.isArray(args[0])||args[0].length<1||args[0].length>(access?.maxWrites??500)||
    typeof args[1]!=='string'||args[1].length>512)
    throw new ExecutionError('INVALID_INPUT','Invalid compute write declaration.');
  const revision=args[1];
  let total=0;
  const files=args[0].map((item:{path?:unknown;size?:unknown})=>{
    if(!item||typeof item!=='object'||Array.isArray(item)||Object.keys(item).sort().join(',')!=='path,size')
      throw new ExecutionError('INVALID_INPUT','Malformed staged file declaration.');
    const selected=path(item.path,true),size=item.size;
    if(access&&!pathMatchesRules(selected,access.write))throw new ExecutionError('SCOPE_DENIED','Worker write exceeds declared access.');
    if(size===null){
      if(access&&(selected==='main.pjs'||selected==='index.html'))
        throw new ExecutionError('PATH_DENIED','Guest computation cannot delete native panels.');
    }else{
      if(typeof size!=='number'||!Number.isSafeInteger(size)||size<0||size>limit-total)
        throw new ExecutionError('LIMIT_EXCEEDED','Compute staged byte declaration exceeds its budget.');
      total+=size;
    }
    return {path:selected,size};
  });
  assertNoPathCollisions(files.map(file=>file.path));
  assertNoFilePathConflicts(files.filter(file=>file.size!==null).map(file=>file.path));
  return {id,revision,files:files.map(file=>({path:file.path,
    stream:file.size===null?null:new ComputeByteStream(file.size,limit)}))};
}
const bootstrap = (scoped: boolean) => `
(() => {
  const nativeBroker = __perchBroker, nativeLog = __perchLog;
  const parse=JSON.parse, stringify=JSON.stringify, toArray=Array.from, ByteArray=Uint8Array, GuestError=Error;
  const apply=Reflect.apply, typedArray=Object.getPrototypeOf(ByteArray.prototype), descriptor=Object.getOwnPropertyDescriptor;
  const tag=descriptor(typedArray,Symbol.toStringTag).get, buffer=descriptor(typedArray,'buffer').get;
  const offset=descriptor(typedArray,'byteOffset').get, length=descriptor(typedArray,'byteLength').get;
  const hostFailures=new WeakMap();
  const reportFailure=hostFailures.set.bind(hostFailures), originalFailure=hostFailures.get.bind(hostFailures);
  const invoke = async (kind, name, args, data) => {
    const raw = await nativeBroker(stringify({kind,name,args}),data);
    if(typeof raw!=='string')return raw;
    const reply = parse(raw);
    if (!reply.ok) {
      const error = new GuestError(reply.error.message);
      error.code=reply.error.code;
      reportFailure(error,reply.failureId);
      throw error;
    }
    return reply.value;
  };
  globalThis.fs = Object.freeze({
    readTextFile: p => invoke('fs','readTextFile',[p]), readFile: async p => new ByteArray(await invoke('fs','readFile',[p])),
    writeTextFile: (p,t) => invoke('fs','writeTextFile',[p,t]),
    writeFile: (p,b) => apply(tag,b,[])==='Uint8Array'?
      invoke('fs','writeFile',[p,apply(offset,b,[]),apply(length,b,[])],apply(buffer,b,[])):
      invoke('fs','writeFile',[p,toArray(b)]),
    list: p => invoke('fs','list',[p]), deleteFile: p => invoke('fs','deleteFile',[p])${scoped?'':`,
    stat: p => invoke('fs','stat',[p]), rename: (a,b) => invoke('fs','rename',[a,b]), delete: p => invoke('fs','delete',[p])`}
  });
  ${scoped?`
  for (const intrinsic of [function(){},async function(){},function*(){},async function*(){}]) {
    Object.defineProperty(Object.getPrototypeOf(intrinsic),'constructor',{value:undefined,writable:false,configurable:false});
  }
  if (!Reflect.deleteProperty(globalThis,'eval')||!Reflect.deleteProperty(globalThis,'Function'))
    throw new GuestError('Dynamic compilation intrinsics could not be removed.');
  `:`globalThis.tools=Object.freeze(Object.fromEntries(${JSON.stringify([...CHILD_TOOLS])}.map(name=>[name,args=>invoke('tool',name,[args])])));`}
  globalThis.console = Object.freeze(Object.fromEntries(['log','info','warn','error','debug'].map(level => [level,(...args)=>nativeLog(stringify({level,args}))])));
  delete globalThis.__perchBroker; delete globalThis.__perchLog;
  return originalFailure;
})();`;

/** Engine entry. Production callers run this inside the bundled dedicated Worker. */
export async function executeCompute(options: ComputeOptions): Promise<ComputeResult> {
  const timeout = options.timeoutMs ?? 120_000;
  const access = options.fileAccess;
  if (!Number.isInteger(timeout) || timeout < 1 || timeout > 3_600_000 || !validComputeSource(options.js,!!access))
    throw new ExecutionError('INVALID_INPUT', 'Compute source or timeout exceeds the documented limit.');
  const memoryLimit = options.memoryLimitBytes ?? 32 * 1024 * 1024;
  if (!Number.isInteger(memoryLimit) || memoryLimit < 1_048_576 || memoryLimit > 64 * 1024 * 1024) throw new ExecutionError('INVALID_INPUT', 'Compute memory must be 1–64 MiB.');
  const maxStaged=stagedByteLimit(options);
  const readView=new ComputeReadView(readByteLimit(options),!!access);
  const modules = options.modules ?? {};
  if (access && options.tools)
    throw new ExecutionError('SCOPE_DENIED','Declared computation cannot receive a child-tool broker.');
  let reads = 0,writesAttempted=0;
  computeSources('',modules,!!access);
  const controller = new AbortController();
  const deadline = Date.now() + timeout;
  const expired = captureElapsedDeadline(deadline);
  let wake: (() => void) | undefined;
  function notify() { const resume = wake; wake = undefined; resume?.(); }
  const onAbort = () => { controller.abort(new ExecutionError('CANCELLED','Compute was cancelled.')); notify(); };
  const deadlineTimer=setTimeout(()=>{
    controller.abort(new ExecutionError('TIMEOUT','Compute deadline expired.'));
    notify();
  },timeout);
  options.signal?.addEventListener('abort', onAbort, { once: true });
  if (options.signal?.aborted) onAbort();
  function releaseControl(){
    clearTimeout(deadlineTimer);
    options.signal?.removeEventListener('abort',onAbort);
    notify();
  }
  const effects: ComputeEffect[] = [];
  const written = new Set<string>();
  const staged = new Map<string, Uint8Array | null>();
  const logs: string[] = [];
  let logBytes = 0;
  let closed = false;
  let calls = 0;
  let fatal:ExecutionError|undefined;
  let runtime: QuickJSRuntime | undefined;
  function observeHeap() {
    if (runtime && quickJSHeapExhausted(runtime))
      fatal ??= new ExecutionError('LIMIT_EXCEEDED', 'Compute exceeded its QuickJS heap budget.');
  }
  const failBudget=(message:string):never=>{
    fatal??=new ExecutionError('LIMIT_EXCEEDED',message);
    throw fatal;
  };
  let activeTool: string | undefined;
  let uncertain = false;
  let baseRevision: string;
  function assertActive() {
    observeHeap();
    if(fatal)throw fatal;
    if (uncertain) throw new ExecutionError('EFFECT_UNKNOWN', 'A child effect requires reconciliation before further computation.', 'UNKNOWN', effects);
    if (controller.signal.aborted) throw controller.signal.reason;
    if (expired()) throw new ExecutionError('TIMEOUT', 'Compute deadline expired.');
  }
  async function awaitActive<T>(work:()=>Promise<T>):Promise<T>{
    assertActive();
    const signal=controller.signal;
    let abort!:()=>void;
    const interrupted=new Promise<never>((_,reject)=>{
      abort=()=>reject(signal.reason);
      signal.addEventListener('abort',abort,{once:true});
    });
    try {return await Promise.race([Promise.resolve().then(()=>{assertActive();return work();}),interrupted]);}
    finally {signal.removeEventListener('abort',abort);}
  }
  async function flush() {
    assertActive();
    if (!staged.size) return;
    const writes = [...staged].map(([p, b]) => ({ path: p, bytes: b }));
    try{
      assertNoPathCollisions(writes.map(write=>write.path));
      assertNoFilePathConflicts(writes.filter(write=>write.bytes!==null).map(write=>write.path));
    }catch(error){if(error instanceof ToolError)throw new ExecutionError(error.code,error.message);throw error;}
    let receipt: { revision: string };
    let invoked=false;
    try {
      receipt=await awaitActive(()=>{
        invoked=true;
        return options.files.writeBatch(writes,baseRevision);
      });
    } catch (error) {
      if(invoked&&(error===controller.signal.reason||!knownNoEffect(error))){
        uncertain=true;
        effects.push({kind:'files',paths:writes.map(write=>write.path),outcome:'unknown'});
      }
      throw error;
    }
    baseRevision = receipt.revision;
    effects.push({ kind: 'files', paths: writes.map(w => w.path), revision: receipt.revision, outcome: 'verified' });
    writes.forEach(w => written.add(w.path));
    staged.clear();
  }
  function stage(p: string, value: Uint8Array | null) {
    if (access && !pathMatchesRules(p, access.write))
      throw new ExecutionError('SCOPE_DENIED', 'Guest write is outside declared access.');
    if(access&&value===null&&(p==='main.pjs'||p==='index.html'))
      throw new ExecutionError('PATH_DENIED','Guest computation cannot delete native panels.');
    if(access&&++writesAttempted>access.maxWrites)failBudget('Guest write count exceeded.');
    const maxFiles = access?.maxWrites ?? 500;
    let total = value?.byteLength ?? 0;
    for (const [other, b] of staged) if (other !== p) total += b?.byteLength ?? 0;
    if (total > maxStaged || staged.size >= maxFiles && !staged.has(p)) failBudget('Compute staging exceeds its byte or file limit.');
    staged.set(p, value);
  }
  function countRead() {
    if (access && ++reads > access.maxReads)
      failBudget('Guest read count exceeded.');
  }
  async function read(p: string): Promise<Uint8Array> {
    countRead();
    if (access && !pathMatchesRules(p, access.read))
      throw new ExecutionError('SCOPE_DENIED', 'Guest read is outside declared access.');
    if (staged.has(p)) { const b = staged.get(p); if (b === null) throw new ExecutionError('INVALID_INPUT', 'File does not exist.'); return b!.slice(); }
    return readView.observe(p,await options.files.read(p));
  }
  async function broker(raw: string,input?:Uint8Array): Promise<string|Uint8Array> {
    assertActive();
    // The native callback enforces this bound before enqueueing host work.
    const request = parseComputeJson(raw, 'Compute broker request') as { kind?: unknown; name?: unknown; args?: unknown };
    if (!Array.isArray(request.args) || typeof request.name !== 'string') throw new ExecutionError('INVALID_INPUT', 'Malformed compute broker request.');
    const args = request.args;
    if (request.kind === 'tool') {
      if (access || !CHILD_TOOLS.has(request.name) || !options.tools || args.length !== 1 || !args[0] || typeof args[0] !== 'object' || Array.isArray(args[0])) throw new ExecutionError('SCOPE_DENIED', 'This child tool is not available to compute.');
      await flush();
      assertActive();
      activeTool = request.name;
      try {
        const result = await options.tools.call(request.name, args[0] as Record<string, unknown>, { signal: controller.signal, deadline });
        if (result && typeof result === 'object' && 'status' in result && ['REJECTED', 'PARTIAL', 'UNKNOWN', 'CANCELLED'].includes(String(result.status))) {
          const status = String(result.status);
          if (status === 'UNKNOWN' || status === 'PARTIAL') { uncertain = true; effects.push({ kind: 'tool', tool: request.name, outcome: 'unknown' }); }
          throw new ExecutionError(status === 'UNKNOWN' ? 'EFFECT_UNKNOWN' : status === 'PARTIAL' ? 'PARTIAL_EFFECT' : 'PROVIDER_REJECTED', 'A child tool failed; inspect its operation before retrying.', status === 'UNKNOWN' ? 'UNKNOWN' : status === 'PARTIAL' ? 'PARTIAL' : 'NONE');
        }
        effects.push({ kind: 'tool', tool: request.name, outcome: 'verified' });
        baseRevision = await options.files.revision();
        return json({ ok: true, value: result });
      } catch (error) {
        if (!knownNoEffect(error)) { uncertain = true; if (!effects.some(e => e.kind === 'tool' && e.tool === request.name && e.outcome === 'unknown')) effects.push({ kind: 'tool', tool: request.name, outcome: 'unknown' }); }
        throw error;
      } finally { activeTool = undefined; }
    }
    if (request.kind !== 'fs') throw new ExecutionError('SCOPE_DENIED', 'Unknown compute broker capability.');
    if(access&&!SCOPED_FILE_METHODS.has(request.name))throw new ExecutionError('SCOPE_DENIED','Unknown scoped compute file capability.');
    let value: unknown;
    const p = request.name === 'list' && (args[0] === undefined || args[0] === null || args[0] === '') ? '' : request.name === 'list' && typeof args[0] === 'string' && ['src', 'scratch', 'imports'].includes(args[0]) ? args[0] : path(args[0], ['writeTextFile', 'writeFile', 'rename', 'delete', 'deleteFile'].includes(request.name));
    switch (request.name) {
      case 'readTextFile': value=textDecoder.decode(await read(p));break;
      case 'readFile': return read(p);
      case 'writeTextFile':
        if(typeof args[1]!=='string'||!isWellFormedUnicode(args[1]))
          throw new ExecutionError('INVALID_INPUT','Text file content must be a well-formed Unicode string.');
        stage(p,textEncoder.encode(args[1]));
        value={path:p,staged:true};
        break;
      case 'writeFile': stage(p,isUint8Array(input)?input:bytes(args[1])); value = { path: p, staged: true }; break;
      case 'deleteFile': case 'delete': stage(p, null); value = { path: p, staged: true }; break;
      case 'rename': { const target = path(args[1], true); if (target === p) throw new ExecutionError('INVALID_INPUT', 'Rename requires two different paths.'); if ((staged.has(target) ? staged.get(target) !== null : (await options.files.list()).includes(target))) throw new ExecutionError('INVALID_INPUT', 'Rename target already exists.'); const content = await read(p); const prior = new Map(staged); try { stage(target, content); stage(p, null); } catch (error) { staged.clear(); for (const entry of prior) staged.set(...entry); throw error; } value = { path: target, staged: true }; break; }
      case 'stat': { const content = await read(p); value = { path: p, size: content.byteLength }; break; }
      case 'list': { countRead(); const files=access?.read.length===0?[]:await options.files.list(); const all = new Set(files.filter(file => !access || pathMatchesRules(path(file), access.read))); for (const [s, b] of staged) { if (!access || pathMatchesRules(s, access.read)) b === null ? all.delete(s) : all.add(s); } value = [...all].filter(s => !p || s === p || s.startsWith(p + '/')).sort(); break; }
      default: throw new ExecutionError('SCOPE_DENIED', 'Unknown compute file capability.');
    }
    return json({ ok: true, value });
  }
  try {baseRevision=await awaitActive(()=>options.files.revision());}
  catch(error) {releaseControl();throw error;}
  let QuickJS:Awaited<NonNullable<typeof modulePromise>>;
  try{QuickJS=await awaitActive(()=>modulePromise??=newQuickJSWASMModuleFromVariant(quickJSVariant));}
  catch(error){
    releaseControl();
    if(error instanceof ExecutionError)throw error;
    modulePromise=undefined;
    throw new ExecutionError('UNSUPPORTED_INTERFACE','Packaged QuickJS WASM initialization failed.');
  }
  let moduleFailure:ExecutionError|undefined;
  let vm: ReturnType<typeof newComputeContext>;
  try {
    runtime = QuickJS.newRuntime();
    runtime.setMemoryLimit(memoryLimit);
    runtime.setMaxStackSize(256 * 1024);
    runtime.setInterruptHandler(() => fatal !== undefined || controller.signal.aborted || expired());
    runtime.setModuleLoader(name => {
      if(!Object.hasOwn(modules,name)){
        moduleFailure=new ExecutionError('SCOPE_DENIED','Module is not in the approved pinned dependency set.');
        throw moduleFailure;
      }
      return modules[name]!;
    });
    assertActive();
    vm = newComputeContext(runtime, !!access);
  } catch (error) {
    try { observeHeap(); } catch { /* The runtime may not have initialized. */ }
    try { runtime?.dispose(); } catch { /* Preserve the primary startup outcome. */ }
    releaseControl();
    throw fatal ?? (error instanceof ExecutionError ? error
      : new ExecutionError('UNSUPPORTED_INTERFACE', 'QuickJS context could not initialize.'));
  }
  const brokerFailures=new Map<number,ReturnType<typeof safeError>>();
  const deferred = new Set<QuickJSDeferredPromise>();
  let serial: Promise<void> = Promise.resolve();
  let resultHandle: QuickJSHandle | undefined;
  let trustedFailureLookup:QuickJSHandle|undefined;
  try {
    const hostBroker = vm.newFunction('__perchBroker', (rawHandle,dataHandle) => {
      if(fatal||++calls>MAX_BROKER_CALLS){
        fatal??=new ExecutionError('LIMIT_EXCEEDED','Compute broker call budget exceeded.');
        return {error:vm.undefined};
      }
      const raw = vm.getString(rawHandle);
      if(raw.length>MAX_MESSAGE_BYTES||textEncoder.encode(raw).byteLength>MAX_MESSAGE_BYTES){
        fatal=new ExecutionError('LIMIT_EXCEEDED','Compute broker message exceeds its byte budget.');
        return {error:vm.undefined};
      }
      let payload:Uint8Array|undefined;
      let invalidPayload:unknown;
      try{
        if(dataHandle&&vm.typeof(dataHandle)!=='undefined'){
          const request=parseComputeJson(raw,'Compute file request') as {kind?:unknown;name?:unknown;args?:unknown};
          const args=request.args;
          if(request.kind!=='fs'||request.name!=='writeFile'||!Array.isArray(args)||vm.typeof(dataHandle)!=='object')
            throw new ExecutionError('INVALID_INPUT','Unexpected compute byte payload.');
          const start=args[1],size=args[2];
          if(!Number.isSafeInteger(start)||start<0||!Number.isSafeInteger(size)||size<0)
            throw new ExecutionError('INVALID_INPUT','Malformed compute byte view.');
          if(size>maxStaged)failBudget('Compute byte staging exceeds its byte budget.');
          const buffer=vm.getArrayBuffer(dataHandle);
          try{
            if(start>buffer.value.length||size>buffer.value.length-start)
              throw new ExecutionError('INVALID_INPUT','Compute byte view exceeds its original buffer.');
            payload=buffer.value.slice(start,start+size);
          }finally{buffer.dispose();}
        }
      }catch(error){invalidPayload=error;}
      observeHeap();
      if(fatal)return {error:vm.undefined};
      const promise = vm.newPromise();
      observeHeap();
      if (fatal) {
        promise.dispose();
        return { error: vm.undefined };
      }
      const requestId=calls;
      deferred.add(promise);
      serial = serial.then(async () => {
        try {
          if (closed) return;
          let reply: string|Uint8Array;
          try {
            if(invalidPayload)throw invalidPayload;
            reply=await broker(raw,payload);
          }
          catch (error) {
            if (closed) return;
            const failure=safeError(error);
            if(access&&['LIMIT_EXCEEDED','REVOKED','STALE_REVISION','STALE_EPOCH','TIMEOUT','CANCELLED'].includes(failure.code))
              fatal??=new ExecutionError(failure.code,failure.message);
            brokerFailures.set(requestId,failure);
            reply=json({ok:false,error:failure,failureId:requestId});
          }
          if (closed) return;
          const handle=typeof reply==='string'?vm.newString(reply):vm.newArrayBuffer(Uint8Array.from(reply).buffer);
          try {
            observeHeap();
            if (fatal) throw fatal;
            promise.resolve(handle);
            observeHeap();
          } finally { handle.dispose(); }
        } catch {
          if (!closed) {
            try { observeHeap(); } catch { /* The VM may have trapped during allocation. */ }
            fatal ??= new ExecutionError('PROVIDER_REJECTED', 'QuickJS could not deliver a broker response.');
            try { promise.reject(); } catch { /* Finalization ends the guest and releases its handles. */ }
          }
        } finally {
          if (deferred.delete(promise)) {
            try { promise.dispose(); } catch { /* Keep host settlement independent of VM cleanup. */ }
          }
          notify();
        }
      });
      return promise.handle;
    });
    try { vm.setProp(vm.global, '__perchBroker', hostBroker); } finally { hostBroker.dispose(); }
    const hostLog = vm.newFunction('__perchLog', value => {
      const raw = vm.getString(value);
      logBytes += textEncoder.encode(raw).byteLength;
      if (logBytes > MAX_CONSOLE_BYTES){
        fatal??=new ExecutionError('LIMIT_EXCEEDED','Console output exceeds 64 KiB.');
        return {error:vm.undefined};
      }
      logs.push(raw.slice(0, 8192));
      return vm.undefined;
    });
    try { vm.setProp(vm.global, '__perchLog', hostLog); } finally { hostLog.dispose(); }
    assertActive();
    const initialized = vm.evalCode(bootstrap(!!access), 'perch-bootstrap.js');
    if (initialized.error) { initialized.error.dispose(); assertActive(); throw new ExecutionError('UNSUPPORTED_INTERFACE', 'Compute environment could not initialize.'); }
    trustedFailureLookup=initialized.value;
    const evaluated = vm.evalCode(`(async () => { const value = await (async () => {\n${options.js}\n})(); return JSON.stringify({value}); })()`, 'workspace-compute.js');
    if(evaluated.error){
      evaluated.error.dispose();
      assertActive();
      throw new ExecutionError('INVALID_INPUT','The guest program could not be compiled.');
    }
    resultHandle = evaluated.value;
    let result: unknown;
    for (;;) {
      assertActive();
      const jobs = runtime.executePendingJobs(100);
      if(jobs.error){
        jobs.error.dispose();
        assertActive();
        throw new ExecutionError(access?'COMPUTE_GUEST_ERROR':'PROVIDER_REJECTED','The guest program failed while processing jobs.');
      }
      assertActive();
      const state = vm.getPromiseState(resultHandle);
      if(state.type==='rejected'){
        const observed=vm.callFunction(trustedFailureLookup,vm.undefined,state.error);
        let failure:ReturnType<typeof safeError>|undefined;
        if(observed.error)observed.error.dispose();
        else{
          failure=vm.typeof(observed.value)==='number'?brokerFailures.get(vm.getNumber(observed.value)):undefined;
          observed.value.dispose();
        }
        let legacyMessage:unknown;
        try{if(!access&&!failure&&!moduleFailure)legacyMessage=(vm.dump(state.error) as {message?:unknown})?.message;}
        finally{state.error.dispose();}
        if(failure)throw new ExecutionError(failure.code,failure.message,failure.effectState);
        assertActive();
        if(moduleFailure)throw moduleFailure;
        throw new ExecutionError(access?'COMPUTE_GUEST_ERROR':'PROVIDER_REJECTED',
          typeof legacyMessage==='string'?legacyMessage.slice(0,500):'The guest program rejected.');
      }
      if (state.type === 'fulfilled') {
        let raw: string;
        try { raw = vm.getString(state.value); } finally { state.value.dispose(); }
        if (textEncoder.encode(raw).byteLength > MAX_MESSAGE_BYTES) throw new ExecutionError('LIMIT_EXCEEDED', 'Compute result exceeds 256 KiB.');
        const decoded = parseComputeJson(raw, 'Compute result') as { value?: unknown };
        result = decoded?.value ?? null;
        if (deferred.size === 0 && !runtime.hasPendingJob()) break;
      }
      if (runtime.hasPendingJob()) continue;
      assertActive();
      await new Promise<void>(resolve => {wake=resolve;});
    }
    assertActive();
    if (access && textEncoder.encode(JSON.stringify({result, consoleOutput:logs})).byteLength > V2_OUTPUT_BYTES)
      throw new ExecutionError('LIMIT_EXCEEDED', 'Compute result and console exceed their shared 192 KiB payload budget.');
    await flush();
    return { result, consoleOutput: logs, filesWritten: [...written].sort(), effects };
  } catch (error) {
    controller.abort();
    try { observeHeap(); } catch { /* Preserve the original failure if the runtime is unavailable. */ }
    const info = fatal??(error instanceof ExecutionError ? error : new ExecutionError('PROVIDER_REJECTED', 'Compute could not complete.'));
    if (activeTool) effects.push({ kind: 'tool', tool: activeTool, outcome: 'unknown' });
    const state = info.effectState !== 'NONE' ? info.effectState
      : effects.some(e => e.outcome === 'unknown') ? 'UNKNOWN' : effects.length ? 'PARTIAL' : 'NONE';
    throw new ExecutionError(info.code, info.message, state, [...effects]);
  } finally {
    closed = true;
    releaseControl();
    for (const owned of [resultHandle, trustedFailureLookup, ...deferred, vm, runtime]) {
      try { owned?.dispose(); } catch { /* The primary outcome and remaining cleanup take precedence. */ }
    }
    deferred.clear();
  }
}

interface ComputeWorkerEndpoint { postMessage(message: unknown): void; onmessage: ((event: MessageEvent) => void) | null }
interface WorkerPending { resolve(value: unknown): void; reject(error: unknown): void; read:boolean; stream?:ComputeByteStream }
/** Called only from the fixed, bundled Worker entry; the guest has no postMessage API. */
export function runComputeWorker(endpoint: ComputeWorkerEndpoint): void {
  let runId: string | undefined;
  let nextId = 0;
  let maxRead=0;
  let startup:{settings:Record<string,unknown>;sources:{name:string|null;stream:ComputeByteStream}[]}|undefined;
  let closed=false;
  const pending = new Map<number, WorkerPending>();
  const finish = (terminal:Record<string,unknown>) => {
    if(closed)return;
    closed=true;
    startup=undefined;
    endpoint.onmessage=null;
    const cancelled=new ExecutionError('CANCELLED','The original compute run closed.');
    for(const entry of pending.values())entry.reject(cancelled);
    pending.clear();
    try {endpoint.postMessage({runId,...terminal});}
    catch { /* The controller deadline still settles a disconnected Worker. */ }
  };
  const request = (kind: string, name: string, args: unknown[],writes?:ComputeWrite[]): Promise<unknown> => new Promise((resolve, reject) => {
    const id = ++nextId;
    pending.set(id,{resolve,reject,read:kind==='fs'&&name==='read'});
    try {
      const request={type:'broker',runId,id,kind,name,args};
      json(request);
      endpoint.postMessage(request);
      if(writes){
        for(const [index,write] of writes.entries()){
          if(write.bytes)sendComputeFrames(write.bytes,(offset,part)=>
            endpoint.postMessage({type:'write-frame',runId,id,index,offset,bytes:part}));
        }
        endpoint.postMessage({type:'write-end',runId,id});
      }
    }
    catch(error) {
      pending.delete(id);
      reject(error instanceof ExecutionError?error:
        new ExecutionError('UNSUPPORTED_INTERFACE','The compute controller could not receive its broker request.'));
    }
  });
  endpoint.onmessage = event => {
    const message = event.data as Record<string, unknown>;
    if(!message||typeof message!=='object'||Array.isArray(message)||!isCanonicalUuid(message.runId,4))return;
    if(runId&&message.runId!==runId)return;
    if(!runId||startup){
      try{
        if(!runId){
          if(message.type!=='start')return;
          runId=message.runId;
          json(message);
          const scoped=!!message.fileAccess;
          if(!Array.isArray(message.resources)||message.resources.length<1||message.resources.length>(scoped?17:33))
            throw new ExecutionError('INVALID_INPUT','Malformed compute startup resources.');
          const names=new Set<string>();
          let moduleBytes=0;
          const sources=message.resources.map((resource:{name?:unknown;size?:unknown},index:number)=>{
            const name=resource?.name,size=resource?.size;
            if(!resource||Object.keys(resource).sort().join(',')!=='name,size'||
              (index===0?name!==null:typeof name!=='string'||!moduleSpecifierPattern.test(name)||names.has(name))||
              typeof size!=='number'||!Number.isSafeInteger(size)||size<0||size>MAX_MESSAGE_BYTES)
              throw new ExecutionError('INVALID_INPUT','Compute startup resource is malformed.');
            if(typeof name==='string'){
              names.add(name);moduleBytes+=size;
              if(scoped&&moduleBytes>512*1024)throw new ExecutionError('LIMIT_EXCEEDED','Compute startup modules exceed their byte budget.');
            }
            return {name:name as string|null,stream:new ComputeByteStream(size,MAX_MESSAGE_BYTES)};
          });
          startup={settings:message,sources};
          endpoint.postMessage({type:'ready',runId});
          return;
        }
        const {settings,sources}=startup!;
        if(message.type==='startup-frame'){
          const index=message.index,first=sources.findIndex(resource=>!resource.stream.complete);
          if(typeof index!=='number'||index<0||index!==first||Object.keys(message).sort().join(',')!=='bytes,index,offset,runId,type')
            throw new ExecutionError('INVALID_INPUT','Compute startup byte frame is out of order.');
          sources[index]!.stream.append(message.offset,message.bytes);
          return;
        }
        if(message.type!=='start-end'||sources.some(resource=>!resource.stream.complete))
          throw new ExecutionError('INVALID_INPUT','Compute startup ended before all resources arrived.');
        startup=undefined;
        const js=textDecoder.decode(sources[0]!.stream.value);
        const modules=Object.fromEntries(sources.slice(1).map(resource=>[resource.name!,textDecoder.decode(resource.stream.value)]));
        launch(settings,js,modules);
      }catch(error){
        finish({type:'error',code:error instanceof ExecutionError?error.code:'INVALID_INPUT',message:'Compute startup validation failed.'});
      }
      return;
    }
    if (message.type === 'reply'||message.type==='read-frame') {
      if(!runId||message.runId!==runId||typeof message.id!=='number')return;
      const entry = pending.get(message.id);
      if (!entry) return;
      if(entry.read&&(message.type==='read-frame'||message.ok===true)){
        try{
          if(message.type==='reply'){
            if(entry.stream||Object.hasOwn(message,'value'))throw new ExecutionError('INVALID_INPUT','Duplicate compute read header.');
            entry.stream=new ComputeByteStream(message.byteLength,maxRead);
          }else{
            if(!entry.stream||Object.keys(message).sort().join(',')!=='bytes,id,offset,runId,type')
              throw new ExecutionError('INVALID_INPUT','Compute read frame does not match its header.');
            entry.stream.append(message.offset,message.bytes);
          }
          if(entry.stream.complete){pending.delete(message.id);entry.resolve(entry.stream.value);}
        }catch(error){pending.delete(message.id);entry.reject(error);}
        return;
      }
      pending.delete(message.id);
      if(message.type!=='reply'||typeof message.ok!=='boolean'||entry.stream){
        entry.reject(new ExecutionError('INVALID_INPUT','Malformed compute broker reply.'));return;
      }
      try { json(message); }
      catch(error){ entry.reject(error);return; }
      message.ok ? entry.resolve(message.value) : entry.reject(new ExecutionError(String(message.code ?? 'PROVIDER_REJECTED'), String(message.message ?? 'Broker rejected.'),
        message.effectState as ExecutionError['effectState'] | undefined));
      return;
    }
    finish({type:'error',code:'INVALID_INPUT',message:'Unexpected compute controller message.'});
  };
  function launch(message:Record<string,unknown>,js:string,modules:Record<string,string>):void {
    const files: ComputeFileBroker = {
      revision: () => request('fs', 'revision', []) as Promise<string>,
      read: p => request('fs', 'read', [p]) as Promise<Uint8Array>,
      list: () => request('fs', 'list', []) as Promise<string[]>,
      writeBatch: (writes,revision)=>request('fs','writeBatch',
        [writes.map(w=>({path:w.path,size:w.bytes?.byteLength??null})),revision],writes) as Promise<{revision:string}>,
    };
    const tools: ComputeToolBroker = { call: (name, args) => request('tool', name, [args]) };
    const numberField=(value:unknown)=>typeof value==='number'?value:NaN;
    maxRead=numberField(message.maxReadBytes);
    if(!Number.isSafeInteger(maxRead)||maxRead<1||maxRead>(message.fileAccess?MAX_FILE_BYTES:MAX_MESSAGE_BYTES)){
      finish({type:'error',code:'INVALID_INPUT',message:'Malformed compute read budget.'});return;
    }
    void executeCompute({js,timeoutMs:numberField(message.timeoutMs),files,
      ...(message.allowTools === true ? {tools} : {}),
      fileAccess:message.fileAccess as ComputeFileAccess|undefined,modules,
      memoryLimitBytes: numberField(message.memoryLimitBytes), maxReadBytes:maxRead,maxStagedBytes: numberField(message.maxStagedBytes) })
      .then(({result,consoleOutput})=>finish({type:'result',result,consoleOutput}),
        error=>finish({type:'error',code:error instanceof ExecutionError?error.code:'PROVIDER_REJECTED',
          message:error instanceof ExecutionError?error.message.slice(0,500):'Compute failed.'}));
  }
}

export interface ComputeWorkerLike extends ComputeWorkerEndpoint { terminate(): void; onerror: ((event: ErrorEvent) => void) | null }
export interface ComputeWorkerClient { execute(options: ComputeOptions): Promise<ComputeResult> }
/** New dedicated Worker per call. Browser CSP refusal is an explicit unsupported result. */
export function createComputeWorkerClient(source: string, createWorker?: (source: string) => ComputeWorkerLike): ComputeWorkerClient {
  return { execute: options => new Promise((resolve, reject) => {
    let worker: ComputeWorkerLike;
    const effects: ComputeEffect[] = [];
    const active = new Map<number,ComputeEffect>();
    const pending = new Set<number>();
    const controller = new AbortController();
    const runId = crypto.randomUUID();
    let done = false;
    if(options.fileAccess&&options.tools){
      reject(new ExecutionError('SCOPE_DENIED','Declared computation cannot receive a child-tool broker.'));return;
    }
    const timeout=options.timeoutMs??120_000;
    if(!Number.isInteger(timeout)||timeout<1||timeout>3_600_000||!validComputeSource(options.js,!!options.fileAccess)){
      reject(new ExecutionError('INVALID_INPUT','Compute source or timeout exceeds the documented limit.'));return;
    }
    const deadline = Date.now() + timeout;
    const expired = captureElapsedDeadline(deadline);
    const maxRead=readByteLimit(options),readView=new ComputeReadView(maxRead,!!options.fileAccess);
    const maxStaged=stagedByteLimit(options);
    const sources=computeSources(options.js,options.modules??{},!!options.fileAccess);
    let startupPhase:'waiting'|'sending'|'started'='waiting';
    let hostReads=0;
    let writeSeen=false;
    let stagedTransfer:ReturnType<typeof declaredWriteTransfer>|undefined;
    let lastRequestId=0;
    const finish = (error?: ExecutionError, value?: ComputeResult) => {
      if (done) return; done = true; clearTimeout(timer); options.signal?.removeEventListener('abort', abort); controller.abort();
      worker.onmessage=null;worker.onerror=null;
      pending.clear();
      active.clear();
      stagedTransfer=undefined;
      try{worker.terminate();}catch{ /* Cleanup must preserve the primary outcome. */ }
      error ? reject(error) : resolve(value!);
    };
    const stop = (code: string, message: string) => {
      const all = [...effects,...active.values()];
      finish(new ExecutionError(code,message,all.some(effect=>effect.outcome==='unknown')?'UNKNOWN':all.length?'PARTIAL':'NONE',all));
    };
    const abort = () => stop('CANCELLED', 'Compute Worker was cancelled; dispatched child effects require reconciliation.');
    const timer = setTimeout(() => stop('TIMEOUT', 'Compute Worker exceeded its deadline; dispatched child effects require reconciliation.'), timeout);
    try {
      if (createWorker) worker = createWorker(source);
      else { const url = URL.createObjectURL(new Blob([source], { type: 'application/javascript' })); try { worker = new Worker(url) as unknown as ComputeWorkerLike; } finally { URL.revokeObjectURL(url); } }
    } catch {
      clearTimeout(timer); reject(new ExecutionError('UNSUPPORTED_INTERFACE', 'The browser blocked the isolated compute Worker. Keep native editing active; inspect CSP and manager support.')); return;
    }
    options.signal?.addEventListener('abort', abort, { once: true });
    if (options.signal?.aborted) { abort(); return; }
    worker.onerror = () => stop('UNSUPPORTED_INTERFACE', 'The isolated compute Worker failed.');
    worker.onmessage = event => {
      if (done) return;
      // A terminal message may win the task-queue race against the deadline timer.
      if (expired()) { stop('TIMEOUT','Compute Worker exceeded its deadline before message delivery.'); return; }
      const message = event.data as Record<string, unknown>;
      if(!message||typeof message!=='object'||Array.isArray(message)||!isCanonicalUuid(message.runId,4)){
        stop('INVALID_INPUT','Compute Worker sent a malformed message.');return;
      }
      if(message.runId!==runId)return;
      if(message.type==='ready'){
        if(startupPhase!=='waiting'||Object.keys(message).sort().join(',')!=='runId,type'){
          stop('INVALID_INPUT','Compute Worker sent a repeated or malformed startup acknowledgement.');return;
        }
        startupPhase='sending';
        try{
          for(const [index,resource] of sources.entries())sendComputeFrames(resource.bytes,(offset,part)=>{
            if(!done)worker.postMessage({type:'startup-frame',runId,index,offset,bytes:part});
          });
          if(done)return;
          startupPhase='started';
          worker.postMessage({type:'start-end',runId});
        }catch{stop('UNSUPPORTED_INTERFACE','The compute Worker could not receive its original startup resources.');}
        return;
      }
      if(startupPhase!=='started'&&message.type!=='error'){
        stop('INVALID_INPUT','Compute Worker replied before startup was complete.');return;
      }
      if(message.type==='write-frame'||message.type==='write-end'){
        const transfer=stagedTransfer;
        try{
          if(!transfer||message.id!==transfer.id)
            throw new ExecutionError('INVALID_INPUT','Compute write message has no matching staged transfer.');
          if(message.type==='write-frame'){
            const index=message.index;
            const first=transfer.files.findIndex(file=>file.stream!==null&&!file.stream.complete);
            if(typeof index!=='number'||index<0||index!==first||Object.keys(message).sort().join(',')!=='bytes,id,index,offset,runId,type')
              throw new ExecutionError('INVALID_INPUT','Compute write frame is out of file order.');
            transfer.files[index]!.stream!.append(message.offset,message.bytes);
            return;
          }
          if(Object.keys(message).sort().join(',')!=='id,runId,type'||transfer.files.some(file=>file.stream!==null&&!file.stream.complete))
            throw new ExecutionError('INVALID_INPUT','Compute write transfer ended before every declared byte arrived.');
          stagedTransfer=undefined;
          queueBroker(transfer.id,'fs','writeBatch',
            [transfer.files.map(file=>({path:file.path,bytes:file.stream?.value??null})),transfer.revision]);
        }catch(error){const failure=safeError(error);stop(failure.code,failure.message);}
        return;
      }
      try{json(message);}catch(error){
        const failure=safeError(error);stop(failure.code,failure.message);return;
      }
      if((message.type==='result'||message.type==='error')&&pending.size){
        stop('INVALID_INPUT','Compute Worker returned before its broker requests settled.');return;
      }
      if (message.type === 'result') {
        if(!Object.hasOwn(message,'result')||message.result===undefined||
          !Array.isArray(message.consoleOutput)||message.consoleOutput.some(line=>typeof line!=='string')){
          stop('INVALID_INPUT','Compute Worker sent a malformed result.');return;
        }
        try {
          const consoleBytes=message.consoleOutput.reduce((size:number,line:string)=>size+textEncoder.encode(line).byteLength,0);
          const output=options.fileAccess?{result:message.result,consoleOutput:message.consoleOutput}:message.result;
          if(consoleBytes>MAX_CONSOLE_BYTES||
            textEncoder.encode(JSON.stringify(output)).byteLength>(options.fileAccess?V2_OUTPUT_BYTES:MAX_MESSAGE_BYTES)){
            stop('LIMIT_EXCEEDED','Compute Worker result exceeds its output budget.');return;
          }
        } catch {
          stop('INVALID_INPUT','Compute Worker result could not be serialized.');return;
        }
        if(effects.some(effect=>effect.outcome==='unknown')){
          stop('EFFECT_UNKNOWN','Compute could not verify an invoked broker effect.');return;
        }
        const filesWritten=[...new Set(effects.flatMap(effect=>effect.paths??[]))].sort();
        finish(undefined,{result:message.result,consoleOutput:message.consoleOutput,filesWritten,effects:[...effects]});return;
      }
      if(message.type==='error'){
        if(typeof message.code!=='string'||!/^[A-Z][A-Z0-9_]{0,63}$/.test(message.code)||
          typeof message.message!=='string'||message.message.length>500){
          stop('INVALID_INPUT','Compute Worker sent a malformed terminal error.');return;
        }
        stop(message.code,message.message);return;
      }
      if (message.type !== 'broker' || !Number.isSafeInteger(message.id) || typeof message.name !== 'string' || !Array.isArray(message.args)) { stop('INVALID_INPUT', 'Compute Worker sent a malformed broker request.'); return; }
      const id = Number(message.id), name = message.name, args = message.args;
      // Guest broker calls are bounded in the Worker; independently reject
      // duplicate/out-of-order protocol IDs and unbounded host message floods.
      if(id!==lastRequestId+1||id>MAX_BROKER_CALLS+2){
        stop('LIMIT_EXCEEDED','Compute Worker exceeded its broker protocol budget.');return;
      }
      lastRequestId=id;
      if(pending.size){stop('INVALID_INPUT','Compute Worker sent overlapping broker requests.');return;}
      pending.add(id);
      if(message.kind==='fs'&&name==='writeBatch'){
        try{
          if(options.fileAccess&&writeSeen)throw new ExecutionError('SCOPE_DENIED','Compute Worker already declared a staged write set.');
          stagedTransfer=declaredWriteTransfer(id,args,options.fileAccess,maxStaged);
          writeSeen=true;
        }catch(error){const failure=safeError(error);stop(failure.code,failure.message);}
        return;
      }
      queueBroker(id,message.kind,name,args);
    };
    function queueBroker(id:number,kind:unknown,name:string,args:unknown[]):void {
      // A message can be queued before cancellation but dispatched after it.
      // Only an actually started broker request can contribute an uncertain effect.
      Promise.resolve().then(async () => {
        if (done) return;
        if (expired()) { stop('TIMEOUT','Compute Worker exceeded its deadline before broker dispatch.'); return; }
        let value: unknown;
        if (kind === 'fs') {
          if((name==='read'||name==='list')&&options.fileAccess&&++hostReads>options.fileAccess.maxReads)
            throw new ExecutionError('LIMIT_EXCEEDED','Compute Worker exceeded its declared read count.');
          switch (name) {
            case 'revision': value = await options.files.revision(); break;
            case 'read': {
              const selected=path(args[0]);
              if(options.fileAccess&&!pathMatchesRules(selected,options.fileAccess.read))
                throw new ExecutionError('SCOPE_DENIED','Worker read exceeds declared access.');
              value = readView.observe(selected,await options.files.read(selected));break;
            }
            case 'list': value = options.fileAccess?.read.length===0?[]:(await options.files.list()).filter(file=>!options.fileAccess||
              pathMatchesRules(path(file),options.fileAccess.read)); break;
            case 'writeBatch': {
              const writes=args[0] as ComputeWrite[];
              const paths=writes.map(write=>write.path);
              active.set(id,{kind:'files',paths,outcome:'unknown'});
              const receipt=await options.files.writeBatch(writes,args[1] as string);
              if(done)return;
              if(typeof receipt?.revision!=='string'||receipt.revision.length>512)
                throw new ExecutionError('EFFECT_UNKNOWN','Worker did not receive a verified file receipt.','UNKNOWN');
              value=receipt;
              effects.push({kind:'files',paths,outcome:'verified',revision:receipt.revision});
              break;
            }
            default: throw new ExecutionError('SCOPE_DENIED', 'Compute Worker requested an unknown file capability.');
          }
        } else {
          if (options.fileAccess || kind !== 'tool' || !CHILD_TOOLS.has(name) || !options.tools || !args[0] || typeof args[0] !== 'object' || Array.isArray(args[0])) throw new ExecutionError('SCOPE_DENIED', 'Compute child tool denied.');
          const invoked:ComputeEffect={kind:'tool',tool:name,outcome:'unknown'};
          active.set(id,invoked);
          value = await options.tools.call(name, args[0] as Record<string, unknown>, { signal: controller.signal, deadline });
          if(done)return;
          const outcome = value && typeof value==='object'&&'status' in value ? value.status : undefined;
          if(outcome==='UNKNOWN'||outcome==='PARTIAL')effects.push(invoked);
          else if(outcome!=='REJECTED'&&outcome!=='CANCELLED')effects.push({kind:'tool',tool:name,outcome:'verified'});
        }
        // Successful broker work is settled even if the Worker cannot receive
        // the reply. Do not attempt a second postMessage after transport failure.
        active.delete(id);
        if (!done) {
          if (expired()) { stop('TIMEOUT','Compute Worker exceeded its deadline before broker reply.'); return; }
          try {
            if(kind==='fs'&&name==='read'&&isUint8Array(value)){
              if(!value.byteLength)pending.delete(id);
              worker.postMessage({type:'reply',runId,id,ok:true,byteLength:value.byteLength});
              sendComputeFrames(value,(offset,part,last)=>{
                if(done)return;
                if(last)pending.delete(id);
                worker.postMessage({type:'read-frame',runId,id,offset,bytes:part});
              });
            }else{
              pending.delete(id);
              const reply={type:'reply',runId,id,ok:true,value};
              json(reply);
              worker.postMessage(reply);
            }
          }
          catch(error) {
            if(error instanceof ExecutionError)stop(error.code,error.message);
            else stop('UNSUPPORTED_INTERFACE','Compute Worker could not receive its broker reply.');
          }
        }
      }).catch(error => {
        pending.delete(id);
        if (done) return;
        const invoked=active.get(id);
        active.delete(id);
        const failure=safeError(error,!!invoked);
        if(invoked&&failure.effectState!=='NONE')effects.push(invoked);
        if (expired()) { stop('TIMEOUT','Compute Worker exceeded its deadline before broker error reply.'); return; }
        try { worker.postMessage({ type: 'reply', runId, id, ok: false, ...failure }); }
        catch { stop('UNSUPPORTED_INTERFACE','Compute Worker could not receive its broker error reply.'); }
      });
    }
    try{
      const start={type:'start',runId,timeoutMs:timeout,allowTools:!!options.tools,fileAccess:options.fileAccess,
        resources:sources.map(resource=>({name:resource.name,size:resource.bytes.byteLength})),memoryLimitBytes:options.memoryLimitBytes??32*1024*1024,
        maxReadBytes:maxRead,maxStagedBytes:maxStaged};
      json(start);
      worker.postMessage(start);
    }catch{stop('UNSUPPORTED_INTERFACE','Compute Worker could not receive its startup message.');}
  }) };
}
