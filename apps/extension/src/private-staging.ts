import {filesystemV2Schemas} from '../../../packages/contracts/src/filesystem-v2.js';
import {encodeTarget} from '../../../packages/contracts/src/target.js';
import {captureElapsedDeadline} from '../../../packages/contracts/src/canonical-operation.js';
import {BrowserError,digest,utf8,type KeyValueStore} from './native-types.js';
import {BoundObjectStore} from './binding-storage.js';
import {TransferSession} from './filesystem-v2.js';
import type {TransactionFence} from './local-authority.js';
import {operationDigestMatches,journalKey} from './operation-journal-access.js';
import type {VerifiedOperationJournal} from './storage-scope.js';
import {readTransferPublicationReceipt} from './vfs.js';

/** Background-only staging. The exact admitted argument digest selects one
 * start/chunk/abort action. No generic storage results, source ACL, native
 * publisher, caller-selected Grant, Binding or Epoch cross this boundary. */
export async function executePrivateStaging(store:KeyValueStore,proof:VerifiedOperationJournal,raw:unknown,
    verify:(mutated:boolean)=>Promise<void>):Promise<unknown>{
  const parsed=filesystemV2Schemas.write.safeParse(raw);
  if(!parsed.success||'files' in parsed.data||parsed.data.mode==='commit')
    throw new BrowserError('INVALID_INPUT','Expected private staging action.');
  const args=parsed.data,authority=proof.staging;
  const expired=captureElapsedDeadline(proof.deadlineMs);
  if(!authority||proof.tool!=='write'||proof.phase!=='RUNNING'||!proof.mayProgress||
     !proof.scope.permissions.includes('WRITE_SOURCE')||expired()||
     (authority.recoveryOnly&&args.mode!=='abort')||
     !await operationDigestMatches(raw,authority.argsDigest,proof.argsCanonicalDigest))
    throw new BrowserError('SCOPE_DENIED','No exact admitted staging authority.');
  const bindingPrefix=journalKey(proof).split(':epoch:')[0]!;
  const epoch=proof.scope.epoch,epochPrefix=bindingPrefix+':epoch:'+epoch;
  let mutated=false;
  const within=(key:string)=>key.startsWith(bindingPrefix+':epoch:');
  const writable=(key:string)=>key.startsWith(epochPrefix+':transfer:');
  const assertDeadline=()=>{if(expired())throw new BrowserError(mutated?'STORAGE_EFFECT_UNKNOWN':'TIMEOUT','Private staging deadline expired.');};
  const fence=async()=>{assertDeadline();await verify(mutated);assertDeadline();};
  const namespace={bindingPrefix,epochPrefix,epoch,readOnly:false,assertCurrent:fence};
  // Internal inventory and quota accounting never project source or key names.
  // A write is possible only to current transfer records, not source roots.
  const restricted:KeyValueStore={
    get:async<T>(key:string)=>{if(!within(key))throw new BrowserError('SCOPE_DENIED','Foreign storage scope.');return store.get<T>(key);},
    list:async()=>{const keys=(await store.list()).filter(within);if(keys.length>4096)throw new BrowserError('QUOTA_EXCEEDED','Binding record limit exceeded.');return keys;},
    ...(store.checkBindingRoom?{async checkBindingRoom(prefix,owner,bytes,count,maxBytes){
      if(prefix!==bindingPrefix||owner!==epoch)throw new BrowserError('SCOPE_DENIED','Exact staging capacity authority unavailable.');
      assertDeadline();
      await store.checkBindingRoom!(prefix,owner,bytes,count,maxBytes);
      assertDeadline();
    }}:{}),
    set:async<T>(key:string,value:T,transferFence?:TransactionFence)=>{
      if(!writable(key))throw new BrowserError('SCOPE_DENIED','Private staging cannot write source.');
      await fence();
      transferFence?.check();
      mutated=true;
      await store.set(key,value,transferFence);
      await fence();
    },
    delete:async(key:string)=>{if(!writable(key))throw new BrowserError('SCOPE_DENIED','Private staging cannot delete source.');await fence();assertDeadline();mutated=true;await store.delete(key);await fence();},
    pruneBindingTransfers:async(prefix:string,current:number)=>{
      if(prefix!==bindingPrefix||current!==epoch||!store.pruneBindingTransfers)throw new BrowserError('SCOPE_DENIED','Exact transfer retention authority unavailable.');
      await fence();assertDeadline();mutated=true;const count=await store.pruneBindingTransfers(prefix,current);await fence();return count;
    }
  };
  const objects=new BoundObjectStore(restricted,namespace,64*1024*1024);
  const transfer=new TransferSession({scope:namespace,store:restricted,assertLocalRoom:(bytes,records)=>objects.assertStorageRoom(bytes,records),
    transferPublicationReceipt:(id,path,prefix=epochPrefix)=>readTransferPublicationReceipt(restricted,namespace,id,path,prefix)});
  await fence();
  try{
    const result=await transfer.transfer(args,{target:encodeTarget(proof.scope),grantId:proof.grantId,operationId:proof.operationId,
      operationKey:authority.operationKey,...(authority.recoveryOnly?{transferRecoveryOnly:true as const}:{}),
      assertCurrent:fence,authorizePublication:async()=>{throw new BrowserError('SCOPE_DENIED','Private staging has no publication authority.');}});
    await fence();
    if(utf8.encode(JSON.stringify(result)).length>16384)throw new BrowserError('LIMIT_EXCEEDED','Private staging receipt exceeds its bound.');
    return result;
  }catch(error){await fence();throw error;}
}
