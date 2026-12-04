import { BrowserError, type KeyValueStore } from './native-types.js';
import {captureElapsedDeadline} from '../../../packages/contracts/src/canonical-operation.js';

export interface TransactionFence {
  check(): void;
  watch(abort: () => void): () => void;
}

export function combineTransactionFences(current:TransactionFence,additional?:TransactionFence):TransactionFence {
  if(!additional)return current;
  return {
    check(){current.check();additional.check();},
    watch(abort){
      const stopCurrent=current.watch(abort);
      try{
        const stopAdditional=additional.watch(abort);
        return ()=>{stopAdditional();stopCurrent();};
      }catch(error){stopCurrent();throw error;}
    },
  };
}

/** Pin each write to the request's captured proof and generation. Reads
 * and privileged capability discovery retain the original store behavior. */
export function withTransactionFence(store:KeyValueStore,
  fence:TransactionFence|(()=>TransactionFence)|undefined):KeyValueStore {
  if(!fence)return store;
  const capture=typeof fence==='function'?fence:()=>fence;
  const pin=(additional?:TransactionFence)=>combineTransactionFences(capture(),additional);
  return {
    get:store.get.bind(store),
    list:store.list.bind(store),
    ...(store.checkBindingRoom?{checkBindingRoom:store.checkBindingRoom.bind(store)}:{}),
    async set(key,value,additional){
      const pinned=pin(additional);
      pinned.check();
      if(!store.compareAndSet)return store.set(key,value,pinned);
      const prior=await store.get(key);
      if(!await store.compareAndSet(key,prior,value,pinned))
        throw new BrowserError('STALE_REVISION','Storage record changed before replacement.');
    },
    async delete(key){
      const pinned=capture();
      pinned.check();
      if(!store.compareAndDelete)return store.delete(key,pinned);
      const prior=await store.get(key);
      if(!await store.compareAndDelete(key,prior,pinned))
        throw new BrowserError('STALE_REVISION','Storage record changed before removal.');
    },
    ...(store.setIfAbsent?{setIfAbsent:(key,value)=>store.setIfAbsent!(key,value,capture())}:{}),
    ...(store.compareAndSet?{compareAndSet:(key,expected,value,additional,root)=>
      store.compareAndSet!(key,expected,value,pin(additional),root)}:{}),
    ...(store.publishBindingRoot?{publishBindingRoot:(prefix,epoch,name,stageId,digest,additional,claim,transfer)=>
      store.publishBindingRoot!(prefix,epoch,name,stageId,digest,pin(additional),claim,transfer)}:{}),
    ...(store.setBindingCheckpointPin?{setBindingCheckpointPin:(prefix,epoch,owner,id,pinned)=>
      store.setBindingCheckpointPin!(prefix,epoch,owner,id,pinned,capture())}:{}),
    ...(store.pruneBindingCheckpoints?{pruneBindingCheckpoints:(prefix,epoch)=>store.pruneBindingCheckpoints!(prefix,epoch,capture())}:{}),
    ...(store.collectBindingOrphans?{collectBindingOrphans:(prefix,epoch)=>store.collectBindingOrphans!(prefix,epoch,capture())}:{}),
    ...(store.pruneBindingOperations?{pruneBindingOperations:(prefix,epoch)=>store.pruneBindingOperations!(prefix,epoch,capture())}:{}),
    ...(store.pruneBindingTransfers?{pruneBindingTransfers:(prefix,epoch)=>store.pruneBindingTransfers!(prefix,epoch,capture())}:{}),
  };
}

/** One background-owned local authority generation. Possession only
 * fences work that already obtained its own authenticated proof. */
export class LocalAuthorityGeneration {
  private readonly lifetime = new AbortController();

  invalidate(): void { this.lifetime.abort(); }

  fence(expiresAt = Number.MAX_SAFE_INTEGER): TransactionFence {
    const signal = this.lifetime.signal;
    const expired = captureElapsedDeadline(expiresAt);
    const check = () => {
      if (signal.aborted || expired())
        throw new BrowserError('SCOPE_DENIED', 'Local storage authority expired or was superseded.');
    };
    return {
      check,
      watch(abort) {
        check();
        signal.addEventListener('abort', abort, { once: true });
        return () => signal.removeEventListener('abort', abort);
      },
    };
  }
}
