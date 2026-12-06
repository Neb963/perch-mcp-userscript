import { fileListingSelector, filesystemV2Schemas, preflightTransferStart, type FilesystemArgs,
  type FilesystemToolV2 } from '../../../packages/contracts/src/filesystem-v2.js';
import { ToolError } from '../../../packages/contracts/src/errors.js';
import { filePublicationPayload, type FilePublication } from '../../../packages/contracts/src/operations-v2.js';
import { assertNoFilePathConflicts, assertNoPathCollisions } from '../../../packages/contracts/src/paths.js';
import { isCanonicalUuid } from '../../../packages/contracts/src/uuid.js';
import { BrowserError, base64ToBytes, bytesToBase64, canonicalPath, digest, encodeSourceText, equalBytes, utf8,
  type FileWrite, type KeyValueStore, type PublicationProgress } from './native-types.js';
import {checkTransfer,assertOpenTransferPrefix,transferDeadlineFence,transferState,maxFileBytes,chunkBytes,type Transfer,type TransferOperation,type TransferPublication} from './transfer-state.js';
import type { VirtualFileSystem, WorkspaceSnapshot } from './vfs.js';
import type { ActiveSegmentPermit } from './segment-invocation.js';
import type { TransactionFence } from './local-authority.js';

type Preconditions = { expectedSourceRevision?: string; expectedLocalRevision?: string };
interface FileCondition { ifSha256?: string; ifAbsent?: true }
type MutationName='write'|'delete'|'rename';
type MutationArgs=(Preconditions & {files: Array<FileCondition & {path:string;encoding:'utf8'|'base64';content:string}>}) |
  FilesystemArgs<'delete'> | FilesystemArgs<'rename'>;
type MutationAction={tool:MutationName;args:MutationArgs & {base?:'previous'}};
interface MutationStage {
  nativeBefore: WorkspaceSnapshot | null;
  local: Awaited<ReturnType<VirtualFileSystem['localView']>>;
  changes: Map<string,FileWrite>;
}
const actionPaths=(args:MutationArgs):string[]=>'files' in args ? args.files.map(file=>file.path) :
  'paths' in args ? args.paths.map(item=>item.path) : args.moves.flatMap(move=>[move.from,move.to]);
interface Metadata {path: string; bytes: number | null; sha256: string | null}
export interface FilesystemCallScope {
  target: string;
  grantId: string;
  operationId: string;
  operationKey?: string;
  transferRecoveryOnly?: true;
  assertCurrent: () => void | Promise<void>;
  filePublication?:true;
  transferPublication?:TransferPublication;
  beforePublication?: () => Promise<void>;
  observePublication?: (progress:PublicationProgress)=>void;
  authorizePublication: (value: {digest: string; paths: string[]; expectedSourceRevision?: string;
    expectedLocalRevision?: string; publication?:FilePublication}) => Promise<ActiveSegmentPermit|void>;
}
type TransferCall = Exclude<FilesystemArgs<'write'>, {mode?: 'inline'}>;
type TransferStorage = Pick<VirtualFileSystem,'store'|'assertLocalRoom'|'transferPublicationReceipt'> & {
  scope?: Pick<NonNullable<VirtualFileSystem['scope']>,'bindingPrefix'|'epochPrefix'|'epoch'>
};
type TransferPublisher = (args: MutationArgs, scope: FilesystemCallScope) => Promise<Record<string,unknown>>;
const transferTail = new WeakMap<TransferStorage, Promise<unknown>>();
const transferLifetime = 600_000;
const inlineBudget = 131_072;
const nativePath = (path: string) => !path.startsWith('scratch/') && !path.startsWith('imports/');
const lexical = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
const stringByteLength = (value: unknown) => utf8.encode(JSON.stringify(value)).length;

function transferOperation(scope: FilesystemCallScope): TransferOperation {
  return {operationId: scope.operationId, operationKey: scope.operationKey ?? null};
}

function holdResult(stage: Transfer, transferId: string): Record<string, unknown> {
  const evidence=stage.result?.status==='PARTIAL'||stage.result?.status==='UNKNOWN'?stage.result:undefined;
  return {...evidence, status: evidence?.status === 'PARTIAL' ? 'PARTIAL' : 'UNKNOWN',
    transferState: 'HOLD', transferId,
    commitOperationId: stage.commit?.operationId ?? null, commitOperationKey: stage.commit?.operationKey ?? null};
}

function commitReceipt(stage: Transfer, transferId: string, result: Record<string, unknown>) {
  return {...result, transferId, commitOperationId: stage.commit?.operationId ?? null,
    commitOperationKey: stage.commit?.operationKey ?? null};
}

function requireDistinctPaths(paths: readonly string[]) {
  try{assertNoPathCollisions(paths);}
  catch(error){if(error instanceof ToolError)throw new BrowserError(error.code,error.message,error.recovery);throw error;}
}
function requireNoPrefixConflicts(paths: readonly string[]) {
  try{assertNoFilePathConflicts(paths);}
  catch(error){if(error instanceof ToolError)throw new BrowserError(error.code,error.message,error.recovery);throw error;}
}
function text(bytes: Uint8Array) {
  try { return new TextDecoder('utf-8', {fatal: true, ignoreBOM: true}).decode(bytes); }
  catch { throw new BrowserError('BINARY_FILE', 'Selected bytes are not complete UTF-8 text. Use base64.'); }
}
function contentBytes(input: string, encoding: 'utf8' | 'base64'): Uint8Array {
  if(encoding==='utf8')return encodeSourceText(input);
  const decoded = base64ToBytes(input);
  if (bytesToBase64(decoded) !== input) throw new BrowserError('INVALID_INPUT', 'Noncanonical base64.');
  return decoded;
}
function lineOffsets(input: Uint8Array, start: number, count: number): [number, number] {
  let line = 1;
  let from = start === 1 ? 0 : -1;
  for (let i = 0; i < input.length; i++) {
    if (input[i] !== 10) continue;
    line++;
    if (line === start) from = i + 1;
    if (line === start + count && from >= 0) return [from, i + 1];
  }
  if (from < 0) throw new BrowserError('INVALID_INPUT', 'Line range starts beyond the file.');
  return [from, input.length];
}
type ReadItem = FilesystemArgs<'read'>['files'][number];
function filePage(item:ReadItem,selected:Uint8Array,sha256:string,totalBytes:number,offset:number){
  const encoding=item.encoding??'utf8';
  const end=offset+selected.length;
  return {path:item.path,encoding,sha256,totalBytes,returnedBytes:selected.length,offset,
    content:encoding==='base64'?bytesToBase64(selected):text(selected),
    next:end<totalBytes?{unit:'bytes' as const,offset:end,length:Math.min(chunkBytes,totalBytes-end),ifSha256:sha256}:null};
}
function binaryPage(item:ReadItem,available:number){
  const range=item.range?.unit==='bytes'?item.range:undefined;
  return {offset:range?.offset??0,length:Math.min(range?.length??chunkBytes,Math.max(1,Math.floor(available/2)))};
}
async function fileResult(item: ReadItem, bytes: Uint8Array, available: number) {
  const sha256 = await digest(bytes);
  if (item.ifSha256 && item.ifSha256 !== sha256) throw new BrowserError('STALE_REVISION', 'Selected file digest changed.');
  const encoding = item.encoding ?? 'utf8';
  let offset = 0, end = bytes.length;
  if (item.range?.unit === 'bytes') {
    offset = item.range.offset;
    end = Math.min(bytes.length, offset + item.range.length);
    if (offset > bytes.length) throw new BrowserError('INVALID_INPUT', 'Byte range starts beyond the file.');
  } else if (item.range) [offset, end] = lineOffsets(bytes, item.range.start, item.range.count);
  if (encoding === 'utf8') text(bytes); // An invalid file cannot be projected as text by slicing around corruption.
  let returnedEnd = Math.min(end, offset + Math.max(1, Math.floor(available / (encoding === 'base64' ? 2 : 6))));
  if (encoding === 'utf8' && returnedEnd < end)
    while (returnedEnd > offset && (bytes[returnedEnd]! & 0xc0) === 0x80) returnedEnd--;
  if (returnedEnd === offset && end > offset) throw new BrowserError('LIMIT_EXCEEDED', 'Text character does not fit in this page.');
  return filePage(item,bytes.subarray(offset,returnedEnd),sha256,bytes.length,offset);
}

export class FilesystemV2 {
  constructor(readonly vfs: VirtualFileSystem) {}
  async run(name: FilesystemToolV2, raw: unknown, scope: FilesystemCallScope): Promise<unknown> {
    await scope.assertCurrent();
    const parsed = filesystemV2Schemas[name].safeParse(raw);
    if (!parsed.success) throw new BrowserError('INVALID_INPUT', 'Invalid filesystem arguments.');
    switch (name) {
      case 'read': return this.read(parsed.data as FilesystemArgs<'read'>, scope);
      case 'list_files': return this.list(parsed.data as FilesystemArgs<'list_files'>, scope);
      case 'write': {
        const args = parsed.data as FilesystemArgs<'write'>;
        if (!('files' in args)) return this.transfer(args, scope);
        return this.mutate('write', args, scope);
      }
      case 'delete': return this.mutate('delete', parsed.data as FilesystemArgs<'delete'>, scope);
      case 'rename': return this.mutate('rename', parsed.data as FilesystemArgs<'rename'>, scope);
    }
  }
  async read(args: FilesystemArgs<'read'>, scope: FilesystemCallScope) {
    requireDistinctPaths(args.files.map(file => file.path));
    const available=Math.floor(inlineBudget/args.files.length);
    const epochPrefix=this.vfs.scope?.epochPrefix;
    const readCurrent=this.vfs.store.readCurrentBindingRange?.bind(this.vfs.store);
    if(epochPrefix&&isCanonicalUuid(scope.operationId)&&readCurrent&&
      !args.expectedSourceRevision&&args.files.every(item=>!nativePath(item.path)&&item.encoding==='base64'&&(!item.range||item.range.unit==='bytes'))){
      const selected=await this.readPrivateRanges(args,scope,epochPrefix,available,readCurrent);
      if(selected)return selected;
    }
    const nativePaths = args.files.filter(file => nativePath(file.path)).map(file => file.path);
    const local = await this.vfs.localView();
    if (args.expectedLocalRevision && local.revision.value !== args.expectedLocalRevision)
      throw new BrowserError('STALE_REVISION', 'Private file revision changed.');
    const full = args.expectedSourceRevision ? await this.vfs.adapter.snapshot() : null;
    if (full && args.expectedSourceRevision !== full.revision)
      throw new BrowserError('STALE_REVISION', 'Native source revision changed.');
    const native = full ? new Map(Object.entries(full.files)) :
      nativePaths.length ? await this.vfs.adapter.readSelectedSource(nativePaths) : new Map();
    const files = [];
    for (const item of args.files) {
      try {
        if(!nativePath(item.path)&&item.encoding==='base64'&&(!item.range||item.range.unit==='bytes')){
          const {offset,length}=binaryPage(item,available);
          const page=await local.readRange(item.path,offset,length,item.ifSha256,scope.operationId);
          files.push(filePage(item,page.bytes,page.sha256,page.totalBytes,offset));
          continue;
        }
        const bytes = nativePath(item.path) ? native.get(item.path) : await local.read(item.path);
        if (!bytes) throw new BrowserError('FILE_NOT_FOUND', 'Selected file does not exist.');
        files.push(await fileResult(item, bytes, available));
      } catch (error) {
        if (!(error instanceof BrowserError) || error.code === 'STALE_EPOCH' || error.code === 'BINDING_MISMATCH') throw error;
        files.push({path: item.path, error: {code: error.code, message: error.message}});
      }
    }
    await scope.assertCurrent();
    return {files, sourceRevision: {value: full?.revision ?? null, verified: !!full},
      localRevision: local.revision};
  }
  private async readPrivateRanges(args:FilesystemArgs<'read'>,scope:FilesystemCallScope,epochPrefix:string,available:number,
      readCurrent:NonNullable<KeyValueStore['readCurrentBindingRange']>){
    const files=[];
    let manifestDigest:string|undefined,revision:{value:string;verified:true}|undefined;
    for(const item of args.files){
      const {offset,length}=binaryPage(item,available);
      const page=await readCurrent(epochPrefix,{direct:true,operationId:scope.operationId,
        path:item.path,offset,length,...(manifestDigest?{manifestDigest}:{}),...(item.ifSha256?{ifSha256:item.ifSha256}:{}),
        ...(args.expectedLocalRevision?{expectedLocalRevision:args.expectedLocalRevision}:{})});
      if(!page){
        if(manifestDigest)throw new BrowserError('STALE_REVISION','The private manifest changed during the read.');
        return null;
      }
      if(manifestDigest&&(page.manifestDigest!==manifestDigest||page.revision.value!==revision?.value))
        throw new BrowserError('STALE_REVISION','The private manifest changed during the read.');
      manifestDigest=page.manifestDigest;
      revision=page.revision;
      const file=page.file;
      files.push('error' in file?{path:item.path,error:file.error}:filePage(item,file.bytes,file.sha256,file.totalBytes,offset));
    }
    if(!revision)return null;
    await scope.assertCurrent();
    return {files,sourceRevision:{value:null,verified:false},localRevision:revision};
  }
  async list(args: FilesystemArgs<'list_files'>, scope: FilesystemCallScope) {
    const {cursor, ...query} = args;
    const limit = args.limit ?? 100;
    const stale=()=>new BrowserError('STALE_REVISION','File manifest or listing query changed. Restart the listing.');
    const separator=cursor?.indexOf('|')??-1;
    if(cursor&&separator<1)throw stale();
    const originalFingerprint=cursor?.slice(0,separator);
    const last=cursor?canonicalPath(cursor.slice(separator+1)):'';
    const matches=fileListingSelector(query,last);
    const epochPrefix=this.vfs.scope?.epochPrefix;
    const native=await this.vfs.adapter.listSourceMetadata();
    const snapshot=epochPrefix&&isCanonicalUuid(scope.operationId)&&(!cursor||originalFingerprint?.startsWith('v1:'))
      ?await this.vfs.store.snapshotBindingManifest?.(epochPrefix,{operationId:scope.operationId,query,after:last}):null;
    let fingerprint:string,selected:Metadata[],revision:{value:string;verified:true};
    if(snapshot){
      fingerprint='v1:'+await digest(JSON.stringify([scope.target,query,native,snapshot.manifestDigest,snapshot.revision.value]));
      if(cursor&&(originalFingerprint!==fingerprint||!snapshot.afterExists&&!native.some(row=>row.path===last)))throw stale();
      selected=[...native.filter(row=>matches(row.path)),...snapshot.files].sort((a,b)=>lexical(a.path,b.path));
      revision=snapshot.revision;
    }else{
      const local=await this.vfs.localView();
      const rows:Metadata[]=[...native,...local.files].sort((a,b)=>lexical(a.path,b.path));
      fingerprint=await digest(JSON.stringify([scope.target,query,rows,local.revision.value]));
      if(cursor&&(originalFingerprint!==fingerprint||!rows.some(row=>row.path===last)))throw stale();
      selected=rows.filter(row=>matches(row.path));
      revision=local.revision;
    }
    const files = selected.slice(0, limit);
    await scope.assertCurrent();
    return {files, namespaces: ['src', 'scratch', 'imports'], sourceRevision: {value: null, verified: false},
      localRevision: revision, nextCursor: selected.length > limit ? fingerprint + '|' + files.at(-1)!.path : null};
  }
  async publishWrites(args: MutationArgs, scope: FilesystemCallScope) {
    return this.mutate('write', args, scope);
  }
  async publishCoherent(actions: readonly MutationAction[], scope: FilesystemCallScope,
    recordStaged: (offset: number, paths: string[]) => Promise<void>) {
    const native = actions.some(({args}) => args.expectedSourceRevision || actionPaths(args).some(nativePath));
    const stagedPaths: string[][] = [];
    let offset = 0;
    let stage: MutationStage;
    try {
      await scope.assertCurrent();
      const local = await this.vfs.localView();
      stage = {nativeBefore: native ? await this.vfs.snapshot() : null, local, changes: new Map()};
      for (const step of actions) {
        await scope.assertCurrent();
        const {base, ...rest} = step.args;
        if (base && stage.changes.size === 0) throw new BrowserError('INVALID_INPUT', 'Previous mutation state is unavailable.');
        const args = base ? {...rest, expectedSourceRevision: stage.nativeBefore?.nativeRevision,
          expectedLocalRevision: local.revision.value} as MutationArgs : rest as MutationArgs;
        await this.mutate(step.tool, args, scope, stage);
        const paths = actionPaths(args);
        await recordStaged(offset, paths);
        stagedPaths.push(paths);
        offset++;
      }
    } catch (error) {
      return {kind: 'staging-failed' as const, stagedPaths, failedOffset: offset, error};
    }
    const finalWrites = [...stage.changes.values()].filter(write => write.bytes !== null ||
      (nativePath(write.path) ? Object.hasOwn(stage.nativeBefore?.files ?? {}, write.path)
        : stage.local.files.some(file => file.path === write.path)));
    const finalPaths = finalWrites.map(write => write.path);
    const written = finalWrites.filter(write => write.bytes !== null);
    const removed = finalWrites.filter(write => write.bytes === null);
    let progress:PublicationProgress={state:'NOT_INVOKED',committed:[],uncertain:[]};
    try {
      const result = written.length || removed.length
        ? await this.publishPlan('batch', [...written, ...removed], stage.nativeBefore, stage.local.revision.value, scope,
          observation=>{progress=observation;})
        : {status:'SUCCEEDED' as const, committed:[]};
      return {kind: 'published' as const, result, stagedPaths, finalPaths, progress};
    } catch (error) {
      return {kind: 'publication-failed' as const, stagedPaths, finalPaths, error, progress};
    }
  }
  private async mutate(name: MutationName, args: MutationArgs, scope: FilesystemCallScope, stage?: MutationStage) {
    const paths=actionPaths(args);
    requireDistinctPaths(paths);
    const native = paths.some(nativePath);
    const local = stage?.local ?? await this.vfs.localView();
    const before = stage ? stage.nativeBefore : native || args.expectedSourceRevision ? await this.vfs.snapshot() : null;
    if (args.expectedSourceRevision && args.expectedSourceRevision !== before?.nativeRevision)
      throw new BrowserError('STALE_REVISION', 'Native source revision changed.');
    if (args.expectedLocalRevision && args.expectedLocalRevision !== local.revision.value)
      throw new BrowserError('STALE_REVISION', 'Private file revision changed.');
    const current = async (path: string) => {
      const staged=stage?.changes.get(path);
      if (staged) return staged.bytes ?? undefined;
      if (nativePath(path)) return before?.files[path];
      if (!local.files.some(file => file.path === path)) return undefined;
      return local.read(path);
    };
    const expect = async (path: string, condition: FileCondition, allowCreate: boolean) => {
      const bytes = await current(path);
      const revisionSupplied = nativePath(path) ? args.expectedSourceRevision : args.expectedLocalRevision;
      if (condition.ifAbsent && condition.ifSha256)
        throw new BrowserError('INVALID_INPUT', 'A file cannot require both absence and an existing digest.');
      if (condition.ifAbsent) {
        if (!allowCreate || bytes) throw new BrowserError('STALE_REVISION', 'Expected an absent file.');
      } else if (condition.ifSha256) {
        if (!bytes || await digest(bytes) !== condition.ifSha256)
          throw new BrowserError('STALE_REVISION', 'Current file digest does not match.');
      } else if (!revisionSupplied || !bytes) {
        throw new BrowserError('INVALID_INPUT', 'A matching file digest, verified revision or explicit absence is required.');
      }
      return bytes;
    };
    const writes: FileWrite[] = [];
    if ('files' in args) {
      for (const file of args.files) {
        await expect(file.path, file, true);
        const bytes = contentBytes(file.content, file.encoding);
        if (bytes.length > maxFileBytes) throw new BrowserError('LIMIT_EXCEEDED', 'File exceeds 16 MiB.');
        if (file.path === 'main.pjs' || file.path === 'index.html') text(bytes);
        writes.push({path: file.path, bytes});
      }
    } else if ('paths' in args) {
      for (const item of args.paths) {
        await expect(item.path, item, false);
        writes.push({path: item.path, bytes: null});
      }
    } else {
      for (const move of args.moves) {
        if (move.from.split('/')[0] !== move.to.split('/')[0] ||
            move.to.toLowerCase().startsWith(move.from.toLowerCase() + '/') ||
            move.from.toLowerCase().startsWith(move.to.toLowerCase() + '/'))
          throw new BrowserError('PATH_DENIED', 'Rename must stay within one writable namespace.');
        const bytes = await expect(move.from, move, false);
        if (await current(move.to)) throw new BrowserError('STALE_REVISION', 'Rename destination already exists.');
        writes.push({path: move.to, bytes: bytes!}, {path: move.from, bytes: null});
      }
    }
    const complete = new Set([...Object.keys(before?.files ?? {}), ...local.files.map(file => file.path)]);
    for (const write of [...stage?.changes.values() ?? [],...writes]) {
      if (write.bytes === null) complete.delete(write.path);
      else complete.add(write.path);
    }
    requireNoPrefixConflicts([...complete]);
    if (stage) {
      for (const write of writes) stage.changes.set(write.path,write);
      return {status:'STAGED', paths:writes.map(write=>write.path)};
    }
    return this.publishPlan(name,writes,before,local.revision.value,scope);
  }
  private async publishPlan(name: string,writes:FileWrite[],before:WorkspaceSnapshot|null,localRevisionValue:string,scope:FilesystemCallScope,
    observePublication?:(progress:PublicationProgress)=>void) {
    const native = writes.some(write=>nativePath(write.path));
    const writeDigests = await Promise.all(writes.map(async (write):Promise<FilePublication['writes'][number]> =>
      [write.path, write.bytes === null ? null : await digest(write.bytes)]));
    const prepared:FilePublication={writes:writeDigests,...(before?.nativeRevision?{expectedSourceRevision:before.nativeRevision}:{}),
      expectedLocalRevision:localRevisionValue,...(scope.transferPublication?{transferId:scope.transferPublication.id}:{})};
    const writeSetDigest = await digest(filePublicationPayload(name,prepared));
    const observe=(progress:PublicationProgress)=>{
      scope.observePublication?.(progress);
      observePublication?.(progress);
    };
    const authorizePublication = async () => {
      await scope.assertCurrent();
      const permit=await scope.authorizePublication({digest:writeSetDigest,paths:writes.map(write=>write.path),
        expectedSourceRevision:prepared.expectedSourceRevision,expectedLocalRevision:localRevisionValue,
        ...(scope.filePublication?{publication:prepared}:{})});
      await scope.assertCurrent();
      if(scope.beforePublication){
        await scope.beforePublication();
        await scope.assertCurrent();
      }
      permit?.assertCurrent();
      return permit;
    };
    if (!native) {
      const localRevision=await this.vfs.writeLocalBatch(writes,localRevisionValue,scope.operationId,scope.assertCurrent,
        authorizePublication,observe,scope.transferPublication);
      return {status: 'SUCCEEDED', committed: writes.map(write => write.path), localRevision};
    }
    const result=await this.vfs.writeBatch(writes,before!.revision,scope.operationId,scope.assertCurrent,
      authorizePublication,observe,scope.transferPublication);
    const localRevision = result.status === 'SUCCEEDED'
      ? await this.vfs.localView().then(view => view.revision, () => ({value: null, verified: false, reason: 'READBACK_UNAVAILABLE'}))
      : undefined;
    return {...result, sourceRevision: {value: result.nativeRevision ?? null, verified: !!result.nativeRevision},
      ...(localRevision ? {localRevision} : {})};
  }
  private transfer(args: TransferCall, scope: FilesystemCallScope): Promise<unknown> {
    return new TransferSession(this.vfs,(args,scope)=>this.mutate('write',args,scope)).transfer(args,scope);
  }
}

/** One durable transfer state machine; staging does not supply a publisher. */
export class TransferSession {
  constructor(private readonly vfs:TransferStorage,private readonly publish?:TransferPublisher){}
  async transfer(args: TransferCall, scope: FilesystemCallScope): Promise<unknown> {
    if(args.mode==='commit'&&!this.publish)throw new BrowserError('SCOPE_DENIED','Private staging cannot publish destinations.');
    const before = transferTail.get(this.vfs) ?? Promise.resolve();
    const next = before.then(() => this.runTransfer(args, scope));
    const after = next.catch(() => undefined);
    transferTail.set(this.vfs, after);
    void after.then(() => { if (transferTail.get(this.vfs) === after) transferTail.delete(this.vfs); });
    return next;
  }

  private async persistTransfer(key: string, stage: Transfer, fence?:TransactionFence): Promise<Transfer> {
    const next: Transfer = {...stage, version: 2, transitionId: crypto.randomUUID()};
    // A write can commit before its acknowledgement is lost. Exact readback
    // proves the transition. A different state never authorizes publication.
    fence?.check();
    let failure:unknown;
    try { await this.vfs.store.set(key, next, fence); } catch (error) { failure=error; }
    const observed = await this.vfs.store.get<Transfer>(key);
    if (observed?.transitionId !== next.transitionId || JSON.stringify(observed) !== JSON.stringify(next)) {
      if(failure instanceof BrowserError&&failure.code==='RESULT_EXPIRED')throw failure;
      throw new BrowserError('EFFECT_UNKNOWN', 'Transfer metadata acknowledgement could not be verified.');
    }
    return next;
  }

  private async clearTransferChunks(key: string, stage: Transfer, scope: FilesystemCallScope, budget: number,
      allKeys?: readonly string[]) {
    const chunkPrefix = key.slice(0, -5) + ':chunk:';
    const keys = (allKeys ?? await this.vfs.store.list()).filter(key => key.startsWith(chunkPrefix));
    let remaining = stage.chunks;
    if (budget > 0 && keys.length > 0) {
      const remove = new Set(keys.slice(0, budget));
      for (const chunkKey of remove) {
        await scope.assertCurrent();
        await this.vfs.store.delete(chunkKey);
      }
      remaining = stage.chunks.filter(chunk => !remove.has(chunkPrefix + chunk.offset));
      await this.persistTransfer(key, {...stage, chunks: remaining});
      budget -= remove.size;
      keys.splice(0, remove.size);
    }
    if (budget > 0 && !keys.length && (stage.retainUntil ?? stage.expiresAt) <= Date.now()) {
      await scope.assertCurrent();
      await this.vfs.store.delete(key);
      budget--;
    }
    return budget;
  }

  private async recoverTransfer(key: string, stage: Transfer, transferId: string, scope: FilesystemCallScope): Promise<Transfer> {
    await scope.assertCurrent();
    if (stage.state === 'VERIFYING') {
      // The dispatch fence is a distinct durable state. An interrupted
      // preflight can never cross that fence without its exact readback.
      return this.persistTransfer(key, {...stage, state: 'REJECTED',
        rejection: {code: 'CONFLICT', message: 'Earlier commit stopped before publication.'},
        retainUntil: Math.max(stage.expiresAt, Date.now() + transferLifetime)});
    }
    // Preserve contradictory terminal metadata for explicit recovery. A
    // success-shaped but mismatched receipt cannot authorize replay or cleanup.
    if(stage.state==='COMMITTED')return stage;
    if (!stage.commit || !['DISPATCHED', 'HOLD'].includes(transferState(stage,transferId))) return stage;
    const epochPrefix = key.slice(0, key.lastIndexOf(':transfer:'));
    const receipt = await this.vfs.transferPublicationReceipt(stage.commit.operationId, stage.path, epochPrefix);
    if (receipt?.state === 'REJECTED') {
      return this.persistTransfer(key, {...stage, state: 'REJECTED',
        rejection: {code: 'CONFLICT', message: 'Earlier publication stopped before any destination effect.'},
        retainUntil: Math.max(stage.expiresAt, Date.now() + transferLifetime)});
    }
    if (receipt?.state === 'SUCCEEDED') {
      const isNative = nativePath(stage.path);
      const revision = receipt.revision ?? null;
      const result = commitReceipt(stage, transferId, {status: 'SUCCEEDED', committed: [stage.path], recovered: true,
        ...(isNative ? {sourceRevision: {value: receipt.nativeRevision ?? null, verified: !!receipt.nativeRevision}}
          : {localRevision: {value: revision, verified: revision !== null}})});
      return this.persistTransfer(key, {...stage, state: 'COMMITTED', result,
        retainUntil: Math.max(stage.expiresAt, Date.now() + transferLifetime)});
    }
    if (stage.state === 'HOLD' && (!receipt?.settled || stage.retentionSettled)) return stage;
    const result = stage.result ?? (receipt?.state === 'PARTIAL'
      ? {status: 'PARTIAL', committed: receipt.committed, uncertainPaths: receipt.uncertainPaths}
      : undefined);
    return this.persistTransfer(key, {...stage, state: 'HOLD', result, retentionSettled: receipt?.settled === true,
      ...(receipt?.settled ? {retainUntil: Math.max(stage.expiresAt, Date.now() + transferLifetime)} : {})});
  }

  private async runTransfer(args: TransferCall, scope: FilesystemCallScope) {
    const wall=Date.now(),elapsed=performance.now();
    await scope.assertCurrent();
    const namespace = this.vfs.scope;
    if (!namespace) throw new BrowserError('INCOMPATIBLE_VERSION', 'Transfer requires versioned Binding storage.');
    const prefix = namespace.epochPrefix + ':transfer:';
    const store = this.vfs.store;
    if (args.mode === 'start') {
      try { preflightTransferStart(args); }
      catch (error) {
        if (error instanceof ToolError) throw new BrowserError(error.code, error.message, error.recovery);
        throw error;
      }
      const start = {...transferOperation(scope), digest: await digest(JSON.stringify(args))};
      const retired = await store.pruneBindingTransfers?.(namespace.bindingPrefix,namespace.epoch) ?? 0;
      await scope.assertCurrent();
      const allKeys = await store.list();
      const keys = allKeys.filter(key => key.startsWith(namespace.bindingPrefix + ':epoch:') &&
        /:transfer:[a-f0-9-]{36}:meta$/.test(key));
      let retained = keys.length;
      let cleanupBudget = 32-retired;
      const open = [];
      for (const key of keys.slice(0, 128)) {
        let stage = checkTransfer(await store.get<Transfer>(key));
        assertOpenTransferPrefix(stage);
        if (key.startsWith(prefix) && stage.target === scope.target && stage.grantId === scope.grantId && stage.start &&
            (start.operationKey !== null ? stage.start.operationKey === start.operationKey : stage.start.operationId === start.operationId)) {
          if (stage.start.digest !== start.digest)
            throw new BrowserError('IDEMPOTENCY_CONFLICT', 'Transfer start identity was used for another destination or payload.');
          return {transferId: key.slice(prefix.length, -5), offset: 0, expiresAt: stage.expiresAt};
        }
        // Prior Epochs are read-only; privileged retirement selects only
        // proven expired records. Never rewrite old Hold evidence here.
        if (key.startsWith(prefix) && stage.target===scope.target && stage.grantId===scope.grantId && !stage.retentionSettled &&
            ['VERIFYING', 'DISPATCHED', 'HOLD'].includes(stage.state)) {
          const transferId = key.slice(-41, -5);
          stage = await this.recoverTransfer(key, stage, transferId, scope);
        }
        const state = transferState(stage,key.slice(-41,-5));
        // A contradictory success or uncorrelated old commit never becomes
        // deletion authority merely because a settlement flag is present.
        const held = (state === 'VERIFYING' || state === 'DISPATCHED' || state === 'HOLD') &&
          (!stage.retentionSettled || stage.state !== 'HOLD');
        if (held || state === 'OPEN' && stage.expiresAt > Date.now()) open.push(stage);
        else if (key.startsWith(prefix) && stage.target===scope.target && stage.grantId===scope.grantId && cleanupBudget > 0) {
          cleanupBudget = await this.clearTransferChunks(key, stage, scope, cleanupBudget, allKeys);
          if (await store.get(key) === undefined) retained--;
        }
      }
      if (keys.length > 128 || retained >= 128 || open.length >= 2 ||
          open.reduce((sum, stage) => sum + stage.totalBytes, 0) + args.totalBytes > 32 * 1024 * 1024)
        throw new BrowserError('QUOTA_EXCEEDED', 'Binding transfer capacity is exhausted. Resolve Holds or remove closed staged transfers.');
      const id = crypto.randomUUID();
      const key = prefix + id + ':meta';
      const stage: Transfer = {...args, target: scope.target, grantId: scope.grantId, start,
        cursor: 0, state: 'OPEN', expiresAt: Date.now() + transferLifetime, chunks: []};
      await this.vfs.assertLocalRoom(stringByteLength(stage) + key.length + 256,1);
      await scope.assertCurrent();
      await this.persistTransfer(key, stage);
      return {transferId: id, offset: 0, expiresAt: stage.expiresAt};
    }
    const key = prefix + args.transferId + ':meta';
    const raw = await store.get<Transfer>(key);
    if (!raw || raw.target !== scope.target || raw.grantId !== scope.grantId)
      throw new BrowserError('NOT_FOUND', 'Transfer is unavailable in this operation scope.');
    let stage = checkTransfer(raw);
    assertOpenTransferPrefix(stage);
    if (args.mode !== 'chunk') stage = await this.recoverTransfer(key, stage, args.transferId, scope);
    const state = transferState(stage,args.transferId);
    if (scope.transferRecoveryOnly) {
      if (state === 'OPEN')
        throw new BrowserError('SCOPE_DENIED', 'Transfer has no previous publication to inspect while a Workspace Hold is unresolved.');
      const outcome = state === 'COMMITTED'
        ? {...commitReceipt(stage, args.transferId, stage.result ?? {}), transferState: state, aborted: false}
        : state === 'ABORTED' || state === 'REJECTED'
          ? {transferId: args.transferId, transferState: state, aborted: state === 'ABORTED',
            originalError: stage.rejection ?? null}
          : holdResult(stage, args.transferId);
      return {status: 'SUCCEEDED', effectState: 'NONE', transferOutcome: outcome};
    }
    if (state === 'DISPATCHED' || state === 'HOLD' || state === 'VERIFYING')
      return holdResult(stage, args.transferId);
    if (state === 'COMMITTED' && args.mode !== 'chunk') {
      const receipt = commitReceipt(stage, args.transferId, stage.result ?? {});
      return args.mode === 'abort' ? {...receipt, aborted: false, transferState: 'COMMITTED'} : receipt;
    }
    if ((state === 'REJECTED' || state === 'ABORTED' && stage.rejection) && args.mode === 'commit') {
      const rejected = stage.rejection;
      throw new BrowserError(rejected?.code ?? 'CONFLICT', rejected?.message ?? 'Earlier transfer commit was rejected.');
    }
    if (args.mode === 'abort' && (state === 'ABORTED' || state === 'REJECTED' || state === 'OPEN')) {
      if (state !== 'ABORTED') {
        await scope.assertCurrent();
        stage = await this.persistTransfer(key, {...stage, state: 'ABORTED',
          retainUntil: Math.max(stage.expiresAt, Date.now() + transferLifetime)});
      }
      await this.clearTransferChunks(key, stage, scope, 32).catch(() => undefined);
      return {aborted: true};
    }
    if (state !== 'OPEN')
      throw new BrowserError('RESULT_EXPIRED', 'Transfer is closed or expired.');
    const stageWindow=transferDeadlineFence(stage.expiresAt,wall,elapsed);
    stageWindow.check();
    if (args.mode === 'chunk') {
      const bytes = contentBytes(args.data, 'base64');
      const sha256 = await digest(bytes);
      const chunkKey = prefix + args.transferId + ':chunk:' + args.offset;
      const durable = await store.get<string>(chunkKey);
      stageWindow.check();
      const current = stage.chunks.find(chunk => chunk.offset === args.offset);
      if (current && current.bytes === bytes.length && current.sha256 === sha256 && durable === args.data) return {offset: stage.cursor};
      if (args.offset !== stage.cursor || (durable !== undefined && durable !== args.data) ||
          bytes.length === 0 || bytes.length > chunkBytes || stage.cursor + bytes.length > stage.totalBytes ||
          (stage.cursor + bytes.length !== stage.totalBytes && bytes.length !== chunkBytes))
        throw new BrowserError('INVALID_INPUT', 'Unexpected transfer offset, data or chunk length.');
      if (durable === undefined) {
        await this.vfs.assertLocalRoom(args.data.length + chunkKey.length + 256,1);
        await scope.assertCurrent();
        stageWindow.check();
        let failure:unknown;
        try { await store.set(chunkKey, args.data, stageWindow); } catch (error) { failure=error; }
        if (await store.get(chunkKey) !== args.data) {
          if(failure instanceof BrowserError&&failure.code==='RESULT_EXPIRED')throw failure;
          throw new BrowserError('EFFECT_UNKNOWN', 'Transfer chunk acknowledgement could not be verified.');
        }
      }
      await scope.assertCurrent();
      const cursor = stage.cursor + bytes.length;
      await this.persistTransfer(key, {...stage, cursor, chunks: [...stage.chunks, {offset: args.offset, bytes: bytes.length, sha256}]},stageWindow);
      return {offset: cursor};
    }
    if (args.mode !== 'commit') throw new BrowserError('RESULT_EXPIRED', 'Transfer is closed.');
    return this.commitTransfer(key, stage, args.transferId, scope, stageWindow);
  }

  private async commitTransfer(key: string, stage: Transfer, transferId: string, scope: FilesystemCallScope, stageWindow:TransactionFence) {
    const store = this.vfs.store;
    const stem = key.slice(0, -5);
    const bytes = new Uint8Array(stage.totalBytes);
    if (stage.cursor !== stage.totalBytes) throw new BrowserError('INVALID_INPUT', 'Transfer is incomplete.');
    let offset = 0;
    for (const chunk of stage.chunks) {
      const raw = await store.get<string>(stem + ':chunk:' + chunk.offset);
      if (!raw || offset !== chunk.offset) throw new BrowserError('STORAGE_CORRUPT', 'Transfer chunk is missing.');
      const data = contentBytes(raw, 'base64');
      if (data.length !== chunk.bytes || await digest(data) !== chunk.sha256)
        throw new BrowserError('STORAGE_CORRUPT', 'Transfer chunk content differs.');
      stageWindow.check();
      bytes.set(data, offset);
      offset += data.length;
    }
    if (offset !== bytes.length || await digest(bytes) !== stage.sha256)
      throw new BrowserError('STORAGE_CORRUPT', 'Transfer file content differs from the declared digest.');
    const content = stage.encoding === 'base64' ? bytesToBase64(bytes) : text(bytes);
    await scope.assertCurrent();
    let durable = await this.persistTransfer(key, {...stage, state: 'VERIFYING', commit: transferOperation(scope)},stageWindow);
    const publication = {...scope,transferPublication:{id:transferId,fence:stageWindow},assertCurrent:async()=>{
      await scope.assertCurrent();
      stageWindow.check();
    },beforePublication: async () => {
      if (durable.state === 'VERIFYING') durable = await this.persistTransfer(key, {...durable, state: 'DISPATCHED'},stageWindow);
    }};
    let result: Record<string, unknown>;
    try {
      const published = await this.publish!({expectedSourceRevision: stage.expectedSourceRevision,
        expectedLocalRevision: stage.expectedLocalRevision, files: [{path: stage.path, encoding: stage.encoding,
          content, ifAbsent: stage.ifAbsent, ifSha256: stage.ifSha256}]}, publication);
      result = commitReceipt(durable, transferId, published);
    } catch (error) {
      const stillPreEffect = durable.state === 'VERIFYING';
      const receipt = stillPreEffect ? undefined : await this.vfs.transferPublicationReceipt(scope.operationId, stage.path);
      if (stillPreEffect || receipt?.state === 'REJECTED') {
        const code = error instanceof BrowserError ? error.code : 'PROVIDER_REJECTED';
        await this.persistTransfer(key, {...durable, state: 'REJECTED',
          rejection: {code, message: 'Transfer publication was rejected before any destination effect.'},
          retainUntil: Math.max(stage.expiresAt, Date.now() + transferLifetime)});
        throw error;
      }
      durable = await this.persistTransfer(key, {...durable, state: 'HOLD'});
      return holdResult(durable, transferId);
    }
    const commitKnown = result.status === 'SUCCEEDED';
    const final: Transfer = {...durable, state: commitKnown ? 'COMMITTED' : 'HOLD', result,
      ...(commitKnown ? {retainUntil: Math.max(stage.expiresAt, Date.now() + transferLifetime)} : {})};
    try { durable = await this.persistTransfer(key, final); }
    catch {
      // A durable VFS journal may settle this later without replay. While
      // its exact acknowledgement is missing, retain the stage and handle.
      return holdResult({...durable, result: {status: commitKnown ? 'UNKNOWN' : result.status}}, transferId);
    }
    if (!commitKnown) return holdResult(durable, transferId);
    await this.clearTransferChunks(key, durable, scope, 32).catch(() => undefined);
    return result;
  }
}
