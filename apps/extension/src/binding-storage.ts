import { validGeneration } from '../../../packages/contracts/src/target.js';
import { canonicalOperationJson } from '../../../packages/contracts/src/canonical-operation.js';
import type { RootPublicationClaim } from '../../../packages/contracts/src/operations-v2.js';
import {isCanonicalUuid} from '../../../packages/contracts/src/uuid.js';
import { BrowserError, base64ToBytes, bytesToBase64, canonicalPath, digest, utf8, type KeyValueStore } from './native-types.js';
import type { TransferPublication } from './transfer-state.js';
import {applyStageDeltas,type StageBegin,type StageDelta} from './binding-stage-delta.js';

const hexDigest = /^[a-f0-9]{64}$/;
const opaqueId = /^[A-Za-z0-9_-]{1,128}$/;
const chunkSize = 192 * 1024;
const maxKeys = 4096;
const maxFiles = 1000;

export interface BindingStorageIdentity {
  workspaceId: string;
  installationId: string;
  assignmentGeneration: number;
  bindingGeneration: number;
  epoch: number;
  generatorId: string;
  draftId: string;
}
export interface BindingStorageScope extends BindingStorageIdentity {
  bindingPrefix: string;
  epochPrefix: string;
  assertCurrent: () => void | Promise<void>;
  readOnly: boolean;
}

export async function resolveBindingStorage(identity: BindingStorageIdentity,
  assertCurrent: BindingStorageScope['assertCurrent'], readOnly = false): Promise<BindingStorageScope> {
  const { workspaceId, installationId, assignmentGeneration, bindingGeneration, epoch, generatorId, draftId } = identity;
  if (!opaqueId.test(workspaceId) || !opaqueId.test(installationId) ||
      !validGeneration(assignmentGeneration) || !validGeneration(bindingGeneration) ||
      !validGeneration(epoch) || epoch < 1 || typeof generatorId !== 'string' ||
      !generatorId || generatorId.length > 256 || typeof draftId !== 'string' || draftId.length > 256)
    throw new BrowserError('BINDING_MISMATCH', 'Exact Binding and Epoch are required for local storage.');
  const nativeHash = await digest(JSON.stringify([generatorId, draftId]));
  const bindingPrefix = ['perch', 'binding-v2', installationId, workspaceId, assignmentGeneration, bindingGeneration, nativeHash].join(':');
  return { ...identity, bindingPrefix, epochPrefix: bindingPrefix + ':epoch:' + epoch, assertCurrent, readOnly };
}

export interface ChunkRef { sha256: string; bytes: number; epoch?: number }
export interface FileRef { sha256: string; bytes: number; chunks: ChunkRef[] }
export interface ObjectRoot { version: 2 | 3; sourceHash: string; sourceBytes: number; fields: Record<string, unknown>; files: Record<string, FileRef>;
  publication?: {version:1;stageId:string;epoch:number}; manifestDigest?:string }
export interface StagingRoot {
  objectName?: string; phase?: 'STAGING' | 'PUBLISHING' | 'PUBLISHED';
  operationId?:string;
  root: ObjectRoot; previous?: ObjectRoot; previousEpoch?: number;
  adoption?: { before?: string[]; after: string[] };
}
/** The exact unchanged previous pointer and all retained bytes were independently read back. */
export class BindingPublicationRejected extends BrowserError {
  constructor(code:unknown) {
    super(code==='TIMEOUT'||code==='RESULT_EXPIRED'?code:
      code==='QUOTA_EXCEEDED'||code==='STORAGE_QUOTA'?'QUOTA_EXCEEDED':'STORAGE_UNAVAILABLE',
      'Binding manifest publication did not commit; the previous pointer and bytes are verified.');
  }
}
interface RootLocation { root: ObjectRoot; epoch: number }
const samePointer = (a:unknown,b:unknown) => JSON.stringify(a) === JSON.stringify(b);
type ObjectScope = Pick<BindingStorageScope, 'bindingPrefix' | 'epochPrefix' | 'epoch' | 'assertCurrent' | 'readOnly'>;
const objectNamePattern = /^(?:local|checkpoint:[a-f0-9-]{36})$/;
const stageIdPattern = /^[a-f0-9-]{36}$/;
const independentBindingRecord = /^(?:observation|superseded|(?:checkpoint|operation|transfer|journal|stage-ack):.+|compat:(?:operation|workspace|lifecycle|artifact|artifacts|manager-draft|backup-signing-key|completion):.+)$/;
const failCorrupt = (message: string): never => { throw new BrowserError('STORAGE_CORRUPT', message); };
function parseAdoptable(record:unknown):Set<string> {
  if (record === undefined) return new Set();
  if (!Array.isArray(record) || record.length > maxKeys ||
      record.some(key => typeof key !== 'string' || !/^[a-f0-9]{64}:[1-9][0-9]{0,5}$/.test(key)))
    return failCorrupt('Invalid adoptable Binding chunk inventory.');
  return new Set(record as string[]);
}
function serializedBytes(key: string, value: unknown): number {
  return utf8.encode(key).length + utf8.encode(JSON.stringify(value)).length;
}

function parseRoot(root: unknown, epoch: number): ObjectRoot {
  if (!root || typeof root !== 'object' || Array.isArray(root)) return failCorrupt('Invalid Binding manifest.');
  const row = root as ObjectRoot;
  if ((row.version !== 2 && row.version !== 3) || !hexDigest.test(row.sourceHash) ||
      !validGeneration(row.sourceBytes) || !row.fields || typeof row.fields !== 'object' ||
      Array.isArray(row.fields) || !row.files || typeof row.files !== 'object' || Array.isArray(row.files) ||
      Object.keys(row.files).length > maxFiles)
    return failCorrupt('Invalid Binding manifest.');
  if (row.publication !== undefined && (!row.publication || row.publication.version !== 1 ||
      typeof row.publication.stageId !== 'string' || !stageIdPattern.test(row.publication.stageId) || row.publication.epoch !== epoch))
    return failCorrupt('Invalid Binding publication receipt.');
  if(row.manifestDigest!==undefined&&(typeof row.manifestDigest!=='string'||!/^v1:[a-f0-9]{64}$/.test(row.manifestDigest)))
    return failCorrupt('Invalid Binding manifest digest.');
  for (const [path, file] of Object.entries(row.files)) {
    let canonical: string;
    try { canonical = canonicalPath(path); }
    catch { return failCorrupt('Invalid file path in Binding manifest.'); }
    if (canonical !== path || !file || !hexDigest.test(file.sha256) || !validGeneration(file.bytes) ||
        file.bytes > 16 * 1024 * 1024 || !Array.isArray(file.chunks) || file.chunks.length !== Math.ceil(file.bytes / chunkSize))
      return failCorrupt('Invalid file reference in Binding manifest.');
    for (const [i, chunk] of file.chunks.entries()) {
      const length = Math.min(chunkSize, file.bytes - i * chunkSize);
      if (!chunk || !hexDigest.test(chunk.sha256) || chunk.bytes !== length ||
          (row.version === 2 ? chunk.epoch !== undefined :
            !validGeneration(chunk.epoch) || chunk.epoch < 1 || chunk.epoch > epoch))
        return failCorrupt('Invalid chunk reference in Binding manifest.');
    }
  }
  return row;
}

async function manifestDigest(bindingPrefix:string,epoch:number,name:string,root:ObjectRoot):Promise<string>{
  const {manifestDigest:_,...manifest}=root;
  return 'v1:'+await digest(canonicalOperationJson([bindingPrefix,epoch,name,manifest]));
}

/** A paged root reader must validate the exact retained metadata, not read
 * referenced source chunks or normalize an older pointer. */
export async function encodeBindingRootPointer(key:string,raw:unknown):Promise<Uint8Array>{
  const match=/^(.+):root:(local|checkpoint:[a-f0-9-]{36})$/.exec(key);
  if(!match)throw new BrowserError('INVALID_INPUT','Expected an exact Binding root key.');
  const {bindingPrefix,epoch}=readOnlyScope(match[1]!);
  const root=parseRoot(raw,epoch);
  if(root.manifestDigest!==undefined&&await manifestDigest(bindingPrefix,epoch,match[2]!,root)!==root.manifestDigest)
    return failCorrupt('Binding manifest digest differs.');
  return utf8.encode(JSON.stringify(raw));
}

/** Structural receipt check for atomic checkpoint retirement. No source bytes
 * are reconstructed or deleted by this check. */
export function checkpointRootReceipt(raw: unknown, epoch: number): {sha256:string; bytes:number} {
  const root = parseRoot(raw,epoch);
  return {sha256:root.sourceHash,bytes:root.sourceBytes};
}

function parseStage(raw: unknown, epoch: number): StagingRoot {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return failCorrupt('Invalid staged Binding manifest.');
  const stage = raw as StagingRoot;
  if (stage.phase !== undefined && stage.phase !== 'STAGING' && stage.phase !== 'PUBLISHING' && stage.phase !== 'PUBLISHED')
    return failCorrupt('Invalid staged Binding publication phase.');
  if (stage.objectName !== undefined && !objectNamePattern.test(stage.objectName))
    return failCorrupt('Invalid staged Binding object name.');
  if(stage.operationId!==undefined&&!isCanonicalUuid(stage.operationId))
    return failCorrupt('Invalid staged Binding Operation identity.');
  const prior = stage.previousEpoch ?? epoch;
  if (!validGeneration(prior) || prior < 1 || prior > epoch || (stage.previousEpoch !== undefined && !stage.previous))
    return failCorrupt('Invalid staged Binding previous Epoch.');
  return {...stage, root: parseRoot(stage.root, epoch),
    ...(stage.previous ? {previous: parseRoot(stage.previous, prior)} : {})};
}

/** Verify the exact prior pointer without trusting caller metadata. A
 * historical inherited pointer cannot substitute for a current root. */
async function exactStagePrevious(store:KeyValueStore,prefix:string,epoch:number,name:string,previous?:{epoch:number;digest:string}){
  const currentKey=prefix+':epoch:'+epoch+':root:'+name;
  if(previous&&(previous.epoch>epoch||previous.epoch<epoch&&name!=='local'))
    throw new BrowserError('STALE_EPOCH','Invalid predecessor Binding root.');
  if((!previous||previous.epoch!==epoch)&&await store.get(currentKey)!==undefined)
    throw new BrowserError('STALE_REVISION','Binding root changed before staging.');
  if(!previous)return undefined;
  const priorKey=prefix+':epoch:'+previous.epoch+':root:'+name;
  const raw=await store.get(priorKey);
  if(raw===undefined||await digest(JSON.stringify(raw))!==previous.digest)
    throw new BrowserError('STALE_REVISION','Original Binding root changed before staging.');
  await encodeBindingRootPointer(priorKey,raw);
  return parseRoot(raw,previous.epoch);
}
export async function reconstructBindingStage(store:KeyValueStore,prefix:string,epoch:number,begin:StageBegin,deltas:readonly StageDelta[]):Promise<StagingRoot>{
  if(begin.header.publication?.epoch!==epoch||deltas.length!==begin.count)
    throw new BrowserError('STALE_EPOCH','Binding stage epoch or metadata count differs.');
  const previous=await exactStagePrevious(store,prefix,epoch,begin.name,begin.previous);
  const h=begin.header;
  // Preserve the original serialized property order and full on-disk format.
  const root:ObjectRoot={version:h.version,sourceHash:h.sourceHash,sourceBytes:h.sourceBytes,fields:h.fields,
    files:applyStageDeltas(previous,deltas),publication:h.publication,manifestDigest:h.manifestDigest};
  await encodeBindingRootPointer(prefix+':epoch:'+epoch+':root:'+begin.name,root);
  const stage:StagingRoot={objectName:begin.name,phase:'STAGING',root,
    ...(begin.operationId?{operationId:begin.operationId}:{}),
    ...(previous?{previous,previousEpoch:begin.previous!.epoch}:{})};
  if(await digest(JSON.stringify(stage))!==begin.digest)
    throw new BrowserError('STORAGE_CORRUPT','Reconstructed Binding stage digest differs.');
  return stage;
}
export function bindingStagePublishing(stage:StagingRoot,epoch:number,priorAdoptable:unknown,atomic:boolean){
  const adoptable=stage.objectName==='local'?parseAdoptable(priorAdoptable):undefined;
  const count=adoptable?.size;
  if(adoptable)for(const location of stageLocations(stage,epoch))for(const ref of chunkReferences(location))
    if(ref.epoch===epoch)adoptable.add(`${ref.sha256}:${ref.bytes}`);
  const newAdoptable=adoptable&&adoptable.size!==count?[...adoptable].sort():undefined;
  const publishing:StagingRoot={...stage,phase:'PUBLISHING',
    ...(atomic&&newAdoptable?{adoption:{before:priorAdoptable as string[]|undefined,after:newAdoptable}}:{})};
  return {publishing,newAdoptable};
}
export async function prepareBindingStagePublishing(store:KeyValueStore,prefix:string,epoch:number,stageId:string,raw:unknown,before:string,after:string):Promise<StagingRoot>{
  if(raw===undefined||await digest(JSON.stringify(raw))!==before)
    throw new BrowserError('STALE_REVISION','Exact retained Binding stage changed.');
  const stage=parseStage(raw,epoch);
  if(!stage.objectName||stage.phase!=='STAGING'||stage.root.publication?.stageId!==stageId||stage.adoption!==undefined)
    throw new BrowserError('STALE_REVISION','Exact retained Binding staging phase is unavailable.');
  await exactStagePrevious(store,prefix,epoch,stage.objectName,stage.previous?{
    epoch:stage.previousEpoch??epoch,digest:await digest(JSON.stringify(stage.previous))}:undefined);
  await encodeBindingRootPointer(prefix+':epoch:'+epoch+':root:'+stage.objectName,stage.root);
  const prior=stage.objectName==='local'?await store.get(prefix+':epoch:'+epoch+':adoptable'):undefined;
  const {publishing}=bindingStagePublishing(stage,epoch,prior,true);
  if(await digest(JSON.stringify(publishing))!==after)
    throw new BrowserError('STALE_REVISION','Binding publication references changed during staging.');
  return publishing;
}

/** Plan only the exact root, reference and stage writes owned by one stage. */
export function bindingRootPublication(bindingPrefix:string,epoch:number,name:string,stageId:string,raw:unknown) {
  const {epochPrefix}=readOnlyScope(bindingPrefix+':epoch:'+epoch);
  if(!objectNamePattern.test(name)||!stageIdPattern.test(stageId))
    throw new BrowserError('INVALID_INPUT','Invalid Binding publication identity.');
  const stage=parseStage(raw,epoch);
  if(stage.objectName!==name||stage.phase!=='PUBLISHING'||stage.root.publication?.stageId!==stageId)
    throw new BrowserError('STALE_REVISION','Exact staged publication is unavailable.');
  const priorEpoch=stage.previousEpoch??epoch;
  const rootKey=epochPrefix+':root:'+name;
  const expected=new Map<string,unknown>([
    [rootKey,priorEpoch===epoch?stage.previous:undefined],
    [epochPrefix+':stage:'+stageId,raw],
  ]);
  const updates=new Map<string,unknown>([
    [rootKey,stage.root],
    [epochPrefix+':stage:'+stageId,{...stage,phase:'PUBLISHED'}],
  ]);
  if(priorEpoch!==epoch)expected.set(bindingPrefix+':epoch:'+priorEpoch+':root:'+name,stage.previous);
  if(stage.adoption!==undefined) {
    if(name!=='local'||!stage.adoption||!Array.isArray(stage.adoption.after))
      return failCorrupt('Invalid staged Binding reference update.');
    const before=parseAdoptable(stage.adoption.before);
    const after=parseAdoptable(stage.adoption.after);
    if([...before].some(ref=>!after.has(ref)))
      return failCorrupt('Publication cannot unpin retained references.');
    expected.set(epochPrefix+':adoptable',stage.adoption.before);
    updates.set(epochPrefix+':adoptable',stage.adoption.after);
  }
  return {expected,updates};
}

function blobKey(bindingPrefix: string, ref: ChunkRef, epoch: number) {
  return `${bindingPrefix}:epoch:${ref.epoch ?? epoch}:chunk:${ref.sha256}:${ref.bytes}`;
}

export async function verifyBindingChunk(key:string,raw:unknown):Promise<Uint8Array>{
  const address=/:chunk:([a-f0-9]{64}):([1-9][0-9]{0,5})$/.exec(key);
  const length=Number(address?.[2]);
  if(!address||length>chunkSize||typeof raw!=='string'||raw.length!==4*Math.ceil(length/3))
    return failCorrupt('Binding chunk is missing or has the wrong length.');
  let bytes:Uint8Array;
  try{bytes=base64ToBytes(raw);}catch{return failCorrupt('Binding chunk encoding is invalid.');}
  if(bytes.length!==length||await digest(bytes)!==address[1]||bytesToBase64(bytes)!==raw)
    return failCorrupt('Binding chunk digest or encoding differs.');
  return bytes;
}

function readOnlyScope(epochPrefix: string): ObjectScope {
  const parts = /^(perch:binding-v2:[A-Za-z0-9_-]{1,128}:[A-Za-z0-9_-]{1,128}:(0|[1-9]\d{0,15}):(0|[1-9]\d{0,15}):[a-f0-9]{64}):epoch:([1-9]\d{0,15})$/.exec(epochPrefix);
  const epoch = Number(parts?.[4]);
  if (!parts || !validGeneration(epoch) || !validGeneration(Number(parts[2])) || !validGeneration(Number(parts[3])))
    throw new BrowserError('BINDING_MISMATCH', 'Exact Binding Epoch prefix is required.');
  return {bindingPrefix: parts[1]!, epochPrefix, epoch, assertCurrent: () => undefined, readOnly: true};
}

function chunkReferences({root, epoch}: RootLocation): ChunkRef[] {
  return Object.values(root.files).flatMap(file => file.chunks.map(ref => ({...ref, epoch: ref.epoch ?? epoch})));
}

function stageLocations(stage: StagingRoot, epoch: number): RootLocation[] {
  return [{root: stage.root, epoch}, ...(stage.previous ? [{root: stage.previous, epoch: stage.previousEpoch ?? epoch}] : [])];
}

/** Return only physical chunks referenced by one exact retained record.
 * This pure parser also lets archive export fingerprint the very same bytes
 * that supplied its reference closure. */
export function boundEpochRecordChunkKeys(epochPrefix:string,key:string,raw:unknown):string[]{
  const {bindingPrefix,epoch}=readOnlyScope(epochPrefix);
  const locations=key.startsWith(epochPrefix+':root:')?[{root:parseRoot(raw,epoch),epoch}]:
    key.startsWith(epochPrefix+':stage:')?stageLocations(parseStage(raw,epoch),epoch):[];
  return [...new Set(locations.flatMap(location=>chunkReferences(location)
    .map(ref=>blobKey(bindingPrefix,ref,location.epoch))))].sort();
}
/** Strict reference closure for current adoption and collection. */
export async function boundEpochChunkKeys(store: KeyValueStore, epochPrefix: string, keys: readonly string[]): Promise<string[]> {
  readOnlyScope(epochPrefix);
  const output=new Set<string>();
  for(const key of keys){
    if(!key.startsWith(epochPrefix+':root:')&&!key.startsWith(epochPrefix+':stage:'))continue;
    for(const chunk of boundEpochRecordChunkKeys(epochPrefix,key,await store.get(key)))output.add(chunk);
  }
  return [...output].sort();
}

function bindingInventory(keys:readonly string[],bindingPrefix:string,epoch:number){
  readOnlyScope(bindingPrefix+':epoch:'+epoch);
  const prefix=bindingPrefix+':epoch:';
  const result:Array<{key:string;epoch:number;suffix:string}>=[];
  for(const key of keys){
    if(!key.startsWith(prefix))continue;
    const match=/^([1-9][0-9]{0,15}):(.+)$/.exec(key.slice(prefix.length));
    const owner=Number(match?.[1]);
    if(!match||!validGeneration(owner)||owner<1)throw new BrowserError('STORAGE_CORRUPT','Malformed Binding Epoch inventory.');
    if(owner>epoch)throw new BrowserError('STALE_EPOCH','A newer Binding writer exists.');
    const suffix=match[2]!;
    if(suffix.startsWith('chunk:')){
      const chunk=/^chunk:[a-f0-9]{64}:([1-9][0-9]{0,5})$/.exec(suffix);
      if(!chunk||Number(chunk[1])>chunkSize)throw new BrowserError('STORAGE_CORRUPT','Malformed Binding chunk key.');
    }
    result.push({key,epoch:owner,suffix});
  }
  if(result.length>maxKeys)throw new BrowserError('LIMIT_EXCEEDED','Binding inventory exceeds its record limit.');
  return result;
}
export function bindingOrphanMetadataKeys(keys:readonly string[],bindingPrefix:string,epoch:number):string[]{
  return bindingInventory(keys,bindingPrefix,epoch)
    .filter(row=>row.suffix.startsWith('root:')||row.suffix.startsWith('stage:')||row.suffix==='adoptable')
    .map(row=>row.key);
}
/** Atomic background mark/sweep plan. Every historical and current root,
 * stage (including its prior manifest) and adoptable byte remains reachable.
 * The transaction reads only candidate chunk entries, not live source bytes. */
export function planBindingOrphanCollection(keys:readonly string[],metadata:ReadonlyMap<string,unknown>,
  bindingPrefix:string,epoch:number,reconciled?:ReadonlySet<string>):string[]{
  return planBindingReachability(keys,metadata,bindingPrefix,epoch,reconciled).orphans;
}
export function planBindingReachability(keys:readonly string[],metadata:ReadonlyMap<string,unknown>,
  bindingPrefix:string,epoch:number,reconciled?:ReadonlySet<string>):{reachable:Set<string>;orphans:string[]}{
  const inventory=bindingInventory(keys,bindingPrefix,epoch);
  const all=new Set(keys),reachable=new Set<string>();
  let currentStage=false;
  for(const row of inventory){
    const {key,suffix}=row;
    if(suffix==='adoptable'){
      const value=metadata.get(key);
      if(!Array.isArray(value)||value.length>maxKeys||value.some(ref=>typeof ref!=='string'||!/^[a-f0-9]{64}:[1-9][0-9]{0,5}$/.test(ref)||Number(ref.split(':')[1])>chunkSize))
        throw new BrowserError('STORAGE_CORRUPT','Invalid retained adoptable chunk inventory.');
      for(const ref of value)reachable.add(bindingPrefix+':epoch:'+row.epoch+':chunk:'+ref);
      continue;
    }
    let locations:RootLocation[]=[];
    if(suffix.startsWith('root:')){
      if(!objectNamePattern.test(suffix.slice(5)))throw new BrowserError('STORAGE_CORRUPT','Invalid retained root name.');
      locations=[{root:parseRoot(metadata.get(key),row.epoch),epoch:row.epoch}];
    }else if(suffix.startsWith('stage:')){
      if(!stageIdPattern.test(suffix.slice(6)))throw new BrowserError('STORAGE_CORRUPT','Invalid retained stage name.');
      currentStage ||= row.epoch===epoch&&!reconciled?.has(key);
      locations=stageLocations(parseStage(metadata.get(key),row.epoch),row.epoch);
    }else if(!suffix.startsWith('chunk:')&&!independentBindingRecord.test(suffix)){
      throw new BrowserError('STORAGE_CORRUPT','Unknown Binding record prevents verification of retained references.');
    }
    for(const location of locations)
      for(const ref of chunkReferences(location))reachable.add(blobKey(bindingPrefix,ref,location.epoch));
  }
  for(const key of reachable)if(!all.has(key))
    throw new BrowserError('STORAGE_CORRUPT','Retained Binding manifest refers to missing bytes.');
  const orphans=currentStage?[]:inventory.filter(row=>row.suffix.startsWith('chunk:')&&!reachable.has(row.key))
    .map(row=>row.key).sort().slice(0,32);
  return {reachable,orphans};
}

export interface BoundStageInspection {
  id: string;
  objectName: string | null;
  stageDigest: string;
  observedRootDigest: string | null;
  observedSourceHash: string | null;
  observedState: 'STAGED_ROOT' | 'PREVIOUS_ROOT' | 'MISSING_ROOT' | 'DIVERGED' | 'UNATTRIBUTED';
  stagedSourceHash: string;
  previousSourceHash: string | null;
}

export async function inspectBoundStage(store: KeyValueStore, epochPrefix: string, stageId: string,
    maxBytes = 64 * 1024 * 1024): Promise<BoundStageInspection> {
  return new BoundObjectStore(store, readOnlyScope(epochPrefix), maxBytes).inspectStage(stageId);
}

export async function readBoundCheckpoint(store: KeyValueStore, epochPrefix: string, checkpointId: string,
    maxBytes = 64 * 1024 * 1024): Promise<Uint8Array | undefined> {
  return new BoundObjectStore(store, readOnlyScope(epochPrefix), maxBytes).get('checkpoint:' + checkpointId);
}

/** Each writer owns its Epoch's mutable roots and immutable chunks. New roots
 * can refer to verified, protected bytes inherited from an older exact Binding. */
export class BoundObjectStore {
  private inheritedLocal?: RootLocation;
  constructor(readonly store: KeyValueStore, readonly scope: ObjectScope, readonly maxBytes: number) {}
  private get prefix() { return this.scope.epochPrefix + ':'; }
  private rootKey(name: string) {
    if (!objectNamePattern.test(name))
      throw new BrowserError('INVALID_INPUT', 'Unknown Binding object name.');
    return this.prefix + 'root:' + name;
  }
  private async readRootPointer(key:string):Promise<unknown>{
    return this.store.readBindingRoot?this.store.readBindingRoot(key):this.store.get(key);
  }
  private async readChunk(ref: ChunkRef, epoch: number): Promise<Uint8Array> {
    const key=blobKey(this.scope.bindingPrefix,ref,epoch);
    return verifyBindingChunk(key,await this.store.get(key));
  }
  private async readRoot({root, epoch}: RootLocation): Promise<Uint8Array> {
    if (root.sourceBytes > this.maxBytes) return failCorrupt('Binding manifest exceeds its byte limit.');
    const files: Record<string, string> = Object.create(null);
    let total = 0;
    for (const [path, file] of Object.entries(root.files)) {
      total += file.bytes;
      if (total > this.maxBytes) return failCorrupt('Binding manifest exceeds its byte limit.');
      const bytes = new Uint8Array(file.bytes);
      let offset = 0;
      for (const ref of file.chunks) {
        bytes.set(await this.readChunk(ref, epoch), offset);
        offset += ref.bytes;
      }
      if (await digest(bytes) !== file.sha256) return failCorrupt('Binding file digest differs.');
      files[path] = bytesToBase64(bytes);
    }
    const result = utf8.encode(JSON.stringify({...root.fields, files}));
    if (result.length > this.maxBytes || result.length !== root.sourceBytes || await digest(result) !== root.sourceHash)
      return failCorrupt('Binding manifest bytes differ from their receipt.');
    return result;
  }
  private async rootLocation(name: string): Promise<RootLocation | undefined> {
    const raw = await this.readRootPointer(this.rootKey(name));
    if (raw !== undefined) return {root: parseRoot(raw, this.scope.epoch), epoch: this.scope.epoch};
    return name === 'local' ? this.inheritedLocal : undefined;
  }
  async adoptLocal(prior: BoundObjectStore): Promise<boolean> {
    if (prior.store !== this.store || prior.scope.bindingPrefix !== this.scope.bindingPrefix || prior.scope.epoch >= this.scope.epoch)
      throw new BrowserError('BINDING_MISMATCH', 'Local adoption requires an earlier Epoch of the exact Binding.');
    await this.scope.assertCurrent();
    const location = await prior.rootLocation('local');
    if (!location) return false;
    await prior.readRoot(location);
    await this.scope.assertCurrent();
    const priorKey = this.scope.bindingPrefix + ':epoch:' + location.epoch + ':root:local';
    if (JSON.stringify(await this.readRootPointer(priorKey)) !== JSON.stringify(location.root) ||
        await this.readRootPointer(this.rootKey('local')) !== undefined)
      throw new BrowserError('STALE_REVISION', 'Binding pointer changed during local adoption.');
    await this.scope.assertCurrent();
    this.inheritedLocal = location;
    return true;
  }
  async get(name: string): Promise<Uint8Array | undefined> {
    const location = await this.rootLocation(name);
    return location === undefined ? undefined : this.readRoot(location);
  }
  async localView() {
    const location = await this.rootLocation('local');
    const root = location?.root;
    const files = Object.entries(root?.files ?? {}).map(([path, file]) => ({path, sha256: file.sha256, bytes: file.bytes}));
    const value = await digest(JSON.stringify(files.map((file) => [file.path, file.sha256, file.bytes])
      .sort(([a], [b]) => String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0)));
    const generation = root?.fields.generation ?? 0;
    if (!validGeneration(generation)) return failCorrupt('Invalid Binding local revision.');
    const requireFile=(path:string)=>{
      const file=root?.files[canonicalPath(path)];
      if(!file)throw new BrowserError('FILE_NOT_FOUND','Binding-local file does not exist.');
      return file;
    };
    const read=async(path:string)=>{
      const reference=requireFile(path);
      const bytes=new Uint8Array(reference.bytes);
      let offset=0;
      for(const ref of reference.chunks){
        bytes.set(await this.readChunk(ref,location!.epoch),offset);
        offset+=ref.bytes;
      }
      if(await digest(bytes)!==reference.sha256)return failCorrupt('Binding file digest differs.');
      return bytes;
    };
    let verifiedManifest:Promise<boolean>|undefined;
    const verifyManifest=async()=>{
      if(!root?.manifestDigest||!location||!(await (verifiedManifest??=manifestDigest(this.scope.bindingPrefix,location.epoch,'local',root)
        .then(digest=>digest===root.manifestDigest))))
        return failCorrupt('Binding manifest digest differs.');
    };
    return {
      revision: {value: generation + ':' + value, verified: true as const},
      manifestDigest:root?.manifestDigest,
      verifyManifest,
      matchesRoot:(candidate:unknown)=>samePointer(candidate,root),
      files,
      read,
      readRange:async(path:string,offset:number,length:number,ifSha256?:string,operationId?:string)=>{
        if(!validGeneration(offset)||!Number.isSafeInteger(length)||length<1||length>chunkSize)
          throw new BrowserError('INVALID_INPUT','Expected a bounded byte range.');
        const reference=requireFile(path);
        if(offset>reference.bytes)throw new BrowserError('INVALID_INPUT','Byte range starts beyond the file.');
        const end=Math.min(reference.bytes,offset+length);
        const sha256=reference.sha256,totalBytes=reference.bytes;
        const {root,epoch}=location!;
        if(root.manifestDigest&&epoch===this.scope.epoch&&isCanonicalUuid(operationId)&&this.store.readBindingRange)
          return this.store.readBindingRange(this.scope.epochPrefix,{operationId,path,offset,length,manifestDigest:root.manifestDigest,
            ...(ifSha256?{ifSha256}:{})});
        if(root.manifestDigest)await verifyManifest();
        if(ifSha256&&ifSha256!==sha256)throw new BrowserError('STALE_REVISION','Selected file digest changed.');
        if(!root.manifestDigest)return {sha256,totalBytes,bytes:(await read(path)).subarray(offset,end)};

        const bytes=new Uint8Array(end-offset);
        if(end>offset){
          const first=Math.floor(offset/chunkSize),last=Math.floor((end-1)/chunkSize);
          let outputOffset=0;
          for(let index=first;index<=last;index++){
            const chunk=await this.readChunk(reference.chunks[index]!,epoch);
            const base=index*chunkSize;
            const selected=chunk.subarray(Math.max(0,offset-base),Math.min(chunk.length,end-base));
            bytes.set(selected,outputOffset);
            outputOffset+=selected.length;
          }
        }
        return {sha256,totalBytes,bytes};
      },
    };
  }
  private async writable(): Promise<void> {
    if (this.scope.readOnly) throw new BrowserError('SCOPE_DENIED', 'Binding object storage is read-only.');
    await this.scope.assertCurrent();
  }
  private async keys(): Promise<string[]> {
    const keys = (await this.store.list()).filter((key) => key.startsWith(this.scope.bindingPrefix + ':epoch:'));
    if (keys.length > maxKeys) throw new BrowserError('QUOTA_EXCEEDED', 'Binding retention has reached its record limit.');
    return keys;
  }
  private async physicalBytes(keys: string[]) {
    let total = 0;
    for (const key of keys) {
      const chunk = /:chunk:[a-f0-9]{64}:([1-9][0-9]{0,5})$/.exec(key);
      if (chunk) {
        const length = Number(chunk[1]);
        if (length > chunkSize) return failCorrupt('Invalid Binding chunk length.');
        const encoded = await this.store.get<string>(key);
        if (typeof encoded !== 'string' || encoded.length !== 4 * Math.ceil(length / 3) || /[^A-Za-z0-9+/=]/.test(encoded))
          return failCorrupt('Invalid Binding chunk storage size or encoding.');
        total += utf8.encode(key).length + 2 + encoded.length;
      } else {
        const value = await this.store.get(key);
        if (value !== undefined) total += serializedBytes(key, value);
      }
      if (total > this.maxBytes) break;
    }
    return total;
  }
  private async checkRoom(additionalBytes:number,additionalRecords:number,keys?:string[]):Promise<void>{
    if(!Number.isSafeInteger(additionalBytes)||additionalBytes<0||
       !Number.isSafeInteger(additionalRecords)||additionalRecords<0)
      throw new BrowserError('INVALID_INPUT','Invalid Binding storage reservation size.');
    if(additionalBytes>this.maxBytes||additionalRecords>maxKeys)
      throw new BrowserError('QUOTA_EXCEEDED','Binding physical storage is full.');
    // A content client cannot enumerate or read original-Grant Operation
    // journals. Account for those bytes and records inside the privileged
    // store, instead of weakening either the quota or the journal ACL.
    if(this.store.checkBindingRoom){
      await this.store.checkBindingRoom(this.scope.bindingPrefix,this.scope.epoch,
        additionalBytes,additionalRecords,this.maxBytes);
      return;
    }
    const inventory=keys??await this.keys();
    if(inventory.length+additionalRecords>maxKeys||
       await this.physicalBytes(inventory)+additionalBytes>this.maxBytes)
      throw new BrowserError('QUOTA_EXCEEDED','Binding physical storage is full.');
  }
  async assertStorageRoom(additionalBytes:number,additionalRecords=0):Promise<void>{
    await this.checkRoom(additionalBytes,additionalRecords);
  }
  private get adoptableKey() { return this.prefix + 'adoptable'; }
  async put(name: string, input: Uint8Array, beforePublish?: () => void | Promise<void>,
    beforeInvoke?:()=>RootPublicationClaim|void,operationId?:string,transfer?:TransferPublication): Promise<void> {
    await this.writable();
    const key = this.rootKey(name);
    if (input.length > this.maxBytes) throw new BrowserError('QUOTA_EXCEEDED', 'Binding object exceeds capacity.');
    const previousPhysical = await this.readRootPointer(key);
    const previous = previousPhysical !== undefined ? {root:parseRoot(previousPhysical,this.scope.epoch),epoch:this.scope.epoch} :
      name === 'local' ? this.inheritedLocal : undefined;
    const sourceHash = await digest(input);
    if (previous?.root.sourceHash === sourceHash) {
      await this.readRoot(previous);
      await this.writable();
      if (!samePointer(await this.readRootPointer(key), previousPhysical) ||
          (previous.epoch !== this.scope.epoch &&
           !samePointer(await this.readRootPointer(this.scope.bindingPrefix + ':epoch:' + previous.epoch + ':root:' + name), previous.root)))
        throw new BrowserError('STALE_REVISION', 'Binding pointer changed during unchanged-object verification.');
      await this.writable();
      return;
    }
    const raw = JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(input)) as Record<string, unknown>;
    const entries = Object.entries(raw.files as Record<string, unknown>);
    const files: Record<string, FileRef> = Object.create(null);
    const additions = new Map<string, string>();
    const keys = await this.keys();
    const existing = new Set(keys);
    const inheritedBytes = new Map<string, ChunkRef>();
    for (const location of [this.inheritedLocal, previous]) {
      if (!location) continue;
      for (const ref of chunkReferences(location))
        inheritedBytes.set(`${ref.sha256}:${ref.bytes}`, ref);
    }
    if (entries.length > maxFiles) throw new BrowserError('LIMIT_EXCEEDED', 'Binding object exceeds its file limit.');
    for (const [path, value] of entries) {
      canonicalPath(path);
      if (typeof value !== 'string') return failCorrupt('Binding file must contain base64.');
      const bytes = base64ToBytes(value);
      if (bytes.length > 16 * 1024 * 1024 || bytesToBase64(bytes) !== value) return failCorrupt('Invalid Binding file encoding.');
      const chunks: ChunkRef[] = [];
      for (let offset = 0; offset < bytes.length; offset += chunkSize) {
        const chunk = bytes.subarray(offset, offset + chunkSize);
        const sha256 = await digest(chunk);
        const ref = inheritedBytes.get(`${sha256}:${chunk.length}`) ??
          {sha256, bytes: chunk.length, epoch: this.scope.epoch};
        chunks.push(ref);
        const chunkKey = blobKey(this.scope.bindingPrefix, ref, this.scope.epoch);
        if (ref.epoch !== this.scope.epoch || existing.has(chunkKey)) await this.readChunk(ref, this.scope.epoch);
        else if (!additions.has(chunkKey)) additions.set(chunkKey, bytesToBase64(chunk));
      }
      files[path] = { sha256: await digest(bytes), bytes: bytes.length, chunks };
    }
    const stageId=crypto.randomUUID();
    const root: ObjectRoot = { version: 3, sourceHash, sourceBytes: input.length,
      fields: { ...raw, files: null }, files,
      ...(this.store.publishBindingRoot ? {publication:{version:1,stageId,epoch:this.scope.epoch}} : {}) };
    const pendingKey = this.prefix + 'stage:' + stageId;
    root.manifestDigest=await manifestDigest(this.scope.bindingPrefix,this.scope.epoch,name,root);
    const stage: StagingRoot = {objectName:name, phase:'STAGING', root,
      ...(this.store.publishBindingRoot&&isCanonicalUuid(operationId)?{operationId}:{}),
      ...(previous ? {previous: previous.root, previousEpoch: previous.epoch} : {})};
    const priorAdoptable=name==='local'?await this.store.get<string[]>(this.adoptableKey):undefined;
    const {publishing,newAdoptable}=bindingStagePublishing(stage,this.scope.epoch,priorAdoptable,!!this.store.publishBindingRoot);
    let additionalBytes = serializedBytes(key, root) + serializedBytes(pendingKey,publishing);
    if (newAdoptable) additionalBytes += serializedBytes(this.adoptableKey, newAdoptable);
    for (const [chunkKey, encoded] of additions) additionalBytes += serializedBytes(chunkKey, encoded);
    const pendingCount = additions.size + 1 + Number(!existing.has(key)) + Number(!!newAdoptable && !existing.has(this.adoptableKey));
    await this.checkRoom(additionalBytes,pendingCount,keys);
    await this.writable();
    if(this.store.stageBindingRoot)await this.store.stageBindingRoot(this.scope.bindingPrefix,this.scope.epoch,stageId,stage);
    else await this.store.set(pendingKey, stage);
    let rootAttempted = false, preserveStage=false;
    try {
      for (const [chunkKey, encoded] of additions) await this.store.set(chunkKey, encoded);
      await this.readRoot({root, epoch:this.scope.epoch});
      if (newAdoptable&&!this.store.publishBindingRoot) await this.store.set(this.adoptableKey, newAdoptable);
      await this.writable();
      if (!samePointer(await this.readRootPointer(key),previousPhysical))
        throw new BrowserError('STALE_REVISION','Binding manifest changed during staging.');
      // Reserve and durably mark the exact prior/intended publication before
      // obtaining the final permit; a crash cannot erase the staged evidence.
      if(this.store.markBindingRootPublishing)await this.store.markBindingRootPublishing(this.scope.bindingPrefix,this.scope.epoch,
        stageId,await digest(JSON.stringify(stage)),await digest(JSON.stringify(publishing)));
      else await this.store.set(pendingKey,publishing);
      const stageDigest=this.store.publishBindingRoot?await digest(JSON.stringify(publishing)):undefined;
      await this.writable();
      if (beforePublish) await beforePublish();
      // Permit acquisition can await remote work. Recheck the exact pointer and
      // current writer after that boundary, before attempting any publication.
      await this.writable();
      if (!samePointer(await this.readRootPointer(key),previousPhysical))
        throw new BrowserError('STALE_REVISION','Binding manifest changed before publication.');
      const claim=beforeInvoke?.();
      transfer?.fence.check();
      rootAttempted = true;
      let failure: unknown;
      let writeFailed = false;
      try {
        if(this.store.publishBindingRoot) {
          const committed=await this.store.publishBindingRoot(this.scope.bindingPrefix,this.scope.epoch,
            name,stageId,stageDigest!,transfer?.fence,claim||undefined,transfer?{id:transfer.id}:undefined);
          if(!committed)throw new BrowserError('STALE_REVISION','Binding manifest changed before atomic publication.');
        } else await this.store.set(key, root,transfer?.fence);
      }
      catch (error) { failure=error; writeFailed=true; }
      if(failure instanceof BrowserError&&failure.code==='STALE_REVISION') {
        rootAttempted=false;
        throw failure;
      }
      const observed = await this.readRootPointer(key);
      if (samePointer(observed,root)) {
        await this.readRoot({root:parseRoot(observed,this.scope.epoch),epoch:this.scope.epoch});
        // Reading immutable chunks is asynchronous. A changed pointer during
        // verification invalidates the commit observation, not the evidence.
        if (!samePointer(await this.readRootPointer(key),root))
          throw new BrowserError('EFFECT_UNKNOWN','Binding pointer changed during publication readback.');
        rootAttempted=false;
        return;
      }
      if (writeFailed && samePointer(observed,previousPhysical)) {
        // A prior inherited root belongs to an older exact Epoch; absence of
        // the current pointer alone is insufficient to establish unchanged data.
        if (previous) {
          const priorKey = this.scope.bindingPrefix+':epoch:'+previous.epoch+':root:'+name;
          if (!samePointer(await this.readRootPointer(priorKey),previous.root))
            throw new BrowserError('EFFECT_UNKNOWN','Previous Binding pointer changed during failed publication.');
          await this.readRoot(previous);
        }
        await this.readRoot({root,epoch:this.scope.epoch});
        // Fence a pointer change during complete byte readback as uncertain.
        if (!samePointer(await this.readRootPointer(key),previousPhysical))
          throw new BrowserError('EFFECT_UNKNOWN','Binding pointer changed during failed publication readback.');
        rootAttempted=false;
        const code=failure instanceof BrowserError?failure.code:undefined;
        preserveStage ||= code==='TIMEOUT'||code==='RESULT_EXPIRED'||!!claim&&
          (code==='SCOPE_DENIED'||code==='REVOKED'||code==='CANCELLED');
        throw new BindingPublicationRejected(code);
      }
      throw new BrowserError('EFFECT_UNKNOWN', 'Binding manifest publication could not be verified. Preserve its staged evidence.');
    } catch (error) {
      if(error instanceof BrowserError&&(['STALE_REVISION','STORAGE_EFFECT_UNKNOWN'].includes(error.code)||beforeInvoke&&['TIMEOUT','RESULT_EXPIRED','CANCELLED','REVOKED'].includes(error.code)))
        preserveStage=true;
      if (rootAttempted)
        throw new BrowserError('EFFECT_UNKNOWN', 'Binding manifest publication requires exact readback reconciliation.');
      throw error;
    } finally {
      if (!rootAttempted&&!preserveStage) await this.store.delete(pendingKey).catch(() => undefined);
    }
  }
  async delete(name: string): Promise<void> {
    await this.writable();
    await this.store.delete(this.rootKey(name));
  }
  async retireCheckpoint(id: string, ownerEpoch: number): Promise<void> {
    if (!stageIdPattern.test(id) || !validGeneration(ownerEpoch) || ownerEpoch < 1 || ownerEpoch > this.scope.epoch)
      throw new BrowserError('BINDING_MISMATCH', 'Checkpoint retirement requires its exact retained Epoch.');
    await this.writable();
    await this.store.delete(`${this.scope.bindingPrefix}:epoch:${ownerEpoch}:root:checkpoint:${id}`);
  }
  async inspectStage(id: string): Promise<BoundStageInspection> {
    if (!stageIdPattern.test(id)) throw new BrowserError('INVALID_INPUT', 'Invalid staged Binding object identifier.');
    const epoch = this.scope.epoch;
    const raw = await this.store.get(this.prefix + 'stage:' + id);
    if (raw === undefined) throw new BrowserError('FILE_NOT_FOUND', 'Staged Binding object is missing.');
    const stage = parseStage(raw, epoch);
    // A valid observed pointer alone does not prove retained staged evidence.
    // Verify the complete staged and previous bytes before offering acknowledgement.
    for (const location of stageLocations(stage, epoch)) await this.readRoot(location);
    const stageDigest = await digest(JSON.stringify(raw));
    const stagedSourceHash = stage.root.sourceHash;
    const previousSourceHash = stage.previous?.sourceHash ?? null;
    let objectName = stage.objectName ?? null;
    if (!objectName) {
      const prefix = this.prefix + 'root:';
      const matches: string[] = [];
      for (const key of (await this.keys()).filter(key => key.startsWith(prefix))) {
        const hash = parseRoot(await this.readRootPointer(key), epoch).sourceHash;
        if (hash === stagedSourceHash || hash === previousSourceHash) matches.push(key.slice(prefix.length));
      }
      if (matches.length === 1) objectName = matches[0]!;
      else if (!matches.length && stage.root.fields.version === 1 &&
          typeof stage.root.fields.lastHash === 'string' && validGeneration(stage.root.fields.generation) &&
          Object.keys(stage.root.fields).every(key => ['version', 'generation', 'lastHash', 'files'].includes(key)))
        objectName = 'local';
    }
    const base = {id, objectName, stageDigest, stagedSourceHash, previousSourceHash};
    if (!objectName) return {...base, observedRootDigest:null, observedSourceHash:null, observedState:'UNATTRIBUTED'};
    let observedEpoch = epoch;
    const currentKey = this.rootKey(objectName);
    const currentPointer = await this.readRootPointer(currentKey);
    let observed = currentPointer;
    if (observed === undefined && objectName === 'local' && stage.previousEpoch && stage.previousEpoch < epoch) {
      observedEpoch = stage.previousEpoch;
      observed = await this.readRootPointer(`${this.scope.bindingPrefix}:epoch:${observedEpoch}:root:local`);
    }
    const verifyPointers = async () => {
      if (JSON.stringify(await this.readRootPointer(currentKey)) !== JSON.stringify(currentPointer) ||
          (observedEpoch !== epoch &&
           JSON.stringify(await this.readRootPointer(this.scope.bindingPrefix + ':epoch:' + observedEpoch + ':root:' + objectName)) !== JSON.stringify(observed)) ||
          JSON.stringify(await this.store.get(this.prefix + 'stage:' + id)) !== JSON.stringify(raw))
        throw new BrowserError('STALE_REVISION', 'Historical stage or observed pointer changed during inspection.');
    };
    if (observed === undefined) {
      await verifyPointers();
      return {...base, observedRootDigest:null, observedSourceHash:null, observedState:'MISSING_ROOT'};
    }
    const root = parseRoot(observed, observedEpoch);
    await this.readRoot({root, epoch:observedEpoch});
    await verifyPointers();
    const observedRootDigest = await digest(JSON.stringify(observed));
    const observedState = root.sourceHash === stagedSourceHash ? 'STAGED_ROOT' :
      root.sourceHash === previousSourceHash ? 'PREVIOUS_ROOT' : 'DIVERGED';
    return {...base, observedRootDigest, observedSourceHash:root.sourceHash, observedState};
  }
  async collectOrphans(): Promise<number> {
    // Snapshot enumeration followed by per-key deletes cannot prove that a
    // concurrent writer did not publish a root referring to one of the keys.
    if(!this.store.collectBindingOrphans)return 0;
    await this.writable();
    return this.store.collectBindingOrphans(this.scope.bindingPrefix,this.scope.epoch);
  }
}

/** Older storage is intentionally retained. Its key prefix is never used by a
 * v2 execution path because v0.2 lacks exact assignment provenance. */
export async function hasQuarantinedWorkspaceData(store: KeyValueStore, workspaceId: string): Promise<boolean> {
  if (!opaqueId.test(workspaceId)) throw new BrowserError('INVALID_INPUT', 'Invalid Workspace ID.');
  return (await store.list()).some((key) => key.startsWith('perch:workspace:' + workspaceId + ':') ||
    key.startsWith('perch:operation:' + workspaceId + ':'));
}
