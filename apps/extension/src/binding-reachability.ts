import { validGeneration } from '../../../packages/contracts/src/target.js';
import { bindingOrphanMetadataKeys, boundEpochRecordChunkKeys, planBindingOrphanCollection, verifyBindingChunk } from './binding-storage.js';
import { collectReconciledStageProof, requireHistoricalRecoveryScope } from './historical-recovery.js';
import { BrowserError, digest, utf8, type KeyValueStore } from './native-types.js';

const bindingByteLimit=64*1024*1024;
const referenceLimit=32_768;
const chunkSuffix=/^chunk:[a-f0-9]{64}:[1-9][0-9]{0,5}$/;

/** Read-only snapshot for an explicitly selected retained Binding. The report
 * records verified references and candidates without conferring deletion authority. */
export async function exportBindingReachability(store:KeyValueStore,scopeId:string):Promise<string>{
  const selected=await requireHistoricalRecoveryScope(store,scopeId);
  const bindingPrefix=selected.prefix.slice(0,selected.prefix.lastIndexOf(':epoch:'));
  const prefix=bindingPrefix+':epoch:';
  const inventory=async()=> (await store.list()).filter(key=>key.startsWith(prefix)).sort();
  const header={format:'perch-binding-reachability-v1',scopeId,bindingDigest:await digest(bindingPrefix)};
  const finish=async(report:Record<string,unknown>)=>{
    if(await store.get('perch:installation-id')!==selected.scope.installationId)
      throw new BrowserError('SCOPE_DENIED','Installation identity changed during reachability verification.');
    return JSON.stringify({...header,...report})+'\n';
  };
  try{
    const keys=await inventory();
    const byEpoch=new Map<string,number>();
    let epoch=selected.scope.epoch;
    for(const key of keys){
      const owner=/^([1-9][0-9]{0,15}):.+$/.exec(key.slice(prefix.length));
      const generation=Number(owner?.[1]);
      if(!owner||!validGeneration(generation))throw new BrowserError('STORAGE_CORRUPT','Malformed Binding Epoch inventory.');
      byEpoch.set(key,generation);
      epoch=Math.max(epoch,generation);
    }
    const records=new Map<string,unknown>();
    const fingerprints=new Map<string,string|null>();
    let verifiedBytes=0;
    const read=async(key:string)=>{
      const raw=await store.get(key);
      if(raw===undefined)throw new BrowserError('STORAGE_CORRUPT','Reachability record disappeared.');
      const json=JSON.stringify(raw);
      verifiedBytes+=utf8.encode(json).byteLength;
      if(verifiedBytes>bindingByteLimit)throw new BrowserError('LIMIT_EXCEEDED','Reachability verification exceeds its byte limit.');
      const hash=await digest(json);
      if(fingerprints.has(key)&&fingerprints.get(key)!==hash)
        throw new BrowserError('STALE_REVISION','A retained record changed during reachability verification.');
      fingerprints.set(key,hash);
      return raw;
    };
    for(const key of bindingOrphanMetadataKeys(keys,bindingPrefix,epoch))records.set(key,await read(key));
    const proof=await collectReconciledStageProof(store,prefix+epoch,keys);
    const proposed=planBindingOrphanCollection(keys,records,bindingPrefix,epoch,proof?.stages);
    for(const [key,raw] of proof?.values??[]){
      const hash=raw===undefined?null:await digest(JSON.stringify(raw));
      if(fingerprints.has(key)&&fingerprints.get(key)!==hash)
        throw new BrowserError('STALE_REVISION','A retained stage changed during reachability verification.');
      fingerprints.set(key,hash);
    }

    const reachable=new Set<string>();
    const references:Array<{record:string;sha256:string;chunks:string[]}>=[];
    const currentStages=new Set<string>();
    let referenceCount=0;
    for(const [key,row] of records){
      const epochPrefix=prefix+byEpoch.get(key)!;
      const chunks=key===epochPrefix+':adoptable'
        ? (row as string[]).map(ref=>epochPrefix+':chunk:'+ref).sort()
        : boundEpochRecordChunkKeys(epochPrefix,key,row);
      referenceCount+=chunks.length;
      if(referenceCount>referenceLimit)throw new BrowserError('LIMIT_EXCEEDED','Reachability verification exceeds its reference limit.');
      for(const chunk of chunks)reachable.add(chunk);
      if(epochPrefix===prefix+epoch&&key.startsWith(epochPrefix+':stage:'))currentStages.add(key);
      references.push({record:key,sha256:fingerprints.get(key)!,chunks});
    }
    const physicalChunks=keys.filter(key=>chunkSuffix.test(key.slice((prefix+byEpoch.get(key)!).length+1)));
    for(const key of physicalChunks)await verifyBindingChunk(key,await read(key));
    const unreferenced=physicalChunks.filter(key=>!reachable.has(key)).slice(0,32);
    const shadowPlan=planBindingOrphanCollection(keys,records,bindingPrefix,epoch,currentStages);
    const unresolved=[...currentStages].some(key=>!proof?.stages.has(key));
    if(JSON.stringify(unreferenced)!==JSON.stringify(shadowPlan)||
      JSON.stringify(unresolved?[]:unreferenced)!==JSON.stringify(proposed))
      throw new BrowserError('STORAGE_CORRUPT','Reachability index and independent retirement plan disagree.');
    for(const [key,hash] of fingerprints){
      const current=await store.get(key);
      if((current===undefined?null:await digest(JSON.stringify(current)))!==hash)
        throw new BrowserError('STALE_REVISION','A reachability record changed during verification.');
    }
    if(JSON.stringify(await inventory())!==JSON.stringify(keys))
      throw new BrowserError('STALE_REVISION','The Binding inventory changed during reachability verification.');
    return finish({status:'VERIFIED',observedEpoch:epoch,inventoryDigest:await digest(JSON.stringify(keys)),references,
      reachableChunks:reachable.size,physicalChunks:physicalChunks.length,unresolvedCurrentStages:unresolved,
      proposedOrphanRemoval:proposed});
  }catch(error){
    if(!(error instanceof BrowserError)||!['STALE_REVISION','STORAGE_CORRUPT','LIMIT_EXCEEDED'].includes(error.code))throw error;
    return finish({status:'QUARANTINED',code:error.code,proposedOrphanRemoval:[]});
  }
}
