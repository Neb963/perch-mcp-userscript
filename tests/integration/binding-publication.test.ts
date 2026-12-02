import assert from 'node:assert/strict';
import test from 'node:test';
import { executeDevelopment, type DevelopmentContext } from '../../apps/extension/src/development-v2.js';
import type { NativeAdapter } from '../../apps/extension/src/adapter.js';
import { BrowserError, snapshotRevision, utf8, type FileWrite, type NativeIdentity } from '../../apps/extension/src/native-types.js';
import { MemoryStore } from '../../apps/extension/src/storage.js';
import { VirtualFileSystem } from '../../apps/extension/src/vfs.js';

class FaultStore extends MemoryStore {
  rejectLocal = false;
  attempts = 0;
  override async set<T>(key: string, value: T): Promise<void> {
    if (this.rejectLocal && key.endsWith(':root:local')) {
      this.attempts++;
      throw new BrowserError('QUOTA_EXCEEDED','Synthetic local pointer transaction rejection.');
    }
    await super.set(key,value);
  }
}
async function fixture(){
  const store = new FaultStore();
  const nativeIdentity:NativeIdentity={generatorId:'generator',draftId:'',slug:'fixture'};
  const nativeFiles:Record<string,Uint8Array>={'main.pjs':utf8.encode('original'),'index.html':utf8.encode('<main/>')};
  let nativeWrites=0;
  const adapter={
    identity:async()=>nativeIdentity,
    probe:async()=>({identity:nativeIdentity,ready:true,sourceRead:true,sourceWrite:true,sourceWriteBlocked:[]}),
    snapshot:async()=>({identity:nativeIdentity,files:Object.fromEntries(Object.entries(nativeFiles).map(([p,b])=>[p,b.slice()])),
      revision:await snapshotRevision(nativeIdentity,nativeFiles),dirty:true,saveState:'unsaved'}),
    applyFiles:async(writes:FileWrite[],revision:string,onDispatch?:()=>Promise<void>,assertCurrent?:()=>Promise<void>)=>{
      assert.equal(revision,await snapshotRevision(nativeIdentity,nativeFiles));
      await onDispatch?.();
      await assertCurrent?.();
      nativeWrites++;
      for(const write of writes)if(write.bytes===null)delete nativeFiles[write.path];else nativeFiles[write.path]=write.bytes.slice();
      return {status:'SUCCEEDED',revision:await snapshotRevision(nativeIdentity,nativeFiles),committed:writes.map(w=>w.path)};
    }
  } as unknown as NativeAdapter;
  const vfs=await VirtualFileSystem.openBound(adapter,store,{workspaceId:'workspace',installationId:'installation',
    assignmentGeneration:1,bindingGeneration:1,epoch:1,generatorId:'generator',draftId:''},{assertCurrent:()=>undefined});
  await vfs.writeLocalBatch([{path:'scratch/previous',bytes:utf8.encode('retained')}],(await vfs.localView()).revision.value);
  store.rejectLocal=true;
  const permits:string[]=[];
  const context:DevelopmentContext={
    envelope:{version:2,target:'w2.workspace.1.1',workspaceId:'workspace',bindingRevision:1,
      assignmentGeneration:1,bindingGeneration:1,connectorId:'connector',grantId:'grant',epoch:1,
      tabInstanceId:'tab',operationId:'operation',operationKey:'k2.'+Date.now()+'.'+crypto.randomUUID(),
      policyRevision:1,permissionRevision:1,deadlineMs:Date.now()+30000,tool:'write',
      args:{files:[{path:'scratch/new',encoding:'utf8',content:'new',ifAbsent:true}]},
      permissions:['READ_SOURCE','WRITE_SOURCE'],traceId:'trace'},
    vfs,signal:new AbortController().signal,assertCurrent:async()=>undefined,
    permit:async kind=>{permits.push(kind);},recordStep:async()=>undefined,
    additional:async()=>{throw new BrowserError('UNSUPPORTED_INTERFACE','Fixture only.');}
  };
  return {store,vfs,nativeFiles,nativeWrites:()=>nativeWrites,context,permits};
}

test('current development write reports proven pointer rejection without creating a Hold',async()=>{
  const f=await fixture();
  const before=await f.vfs.localView();
  await assert.rejects(executeDevelopment(f.context),(e:unknown)=>e instanceof BrowserError&&e.code==='QUOTA_EXCEEDED');
  assert.equal(f.store.attempts,1);
  assert.deepEqual(f.permits,['source-publication']);
  const after=await f.vfs.localView();
  assert.deepEqual(after.revision,before.revision);
  assert.deepEqual(await after.read('scratch/previous'),utf8.encode('retained'));
  assert.ok(!after.files.some(file=>file.path==='scratch/new'));
  assert.deepEqual(await f.vfs.unresolved(),[]);
  const keys=(await f.store.list()).filter(k=>k.includes(':journal:'));
  const journals=await Promise.all(keys.map(k=>f.store.get<{gatewayOperationId?:string;state:string}>(k)));
  assert.equal(journals.find(j=>j?.gatewayOperationId==='operation')?.state,'REJECTED');
  assert.equal(f.nativeWrites(),0);
});

test('mixed native and private publication reports only committed native paths after proven local rejection',async()=>{
  const f=await fixture();
  const before=await f.vfs.snapshot();
  const receipt=await f.vfs.writeBatch([{path:'main.pjs',bytes:utf8.encode('committed')},
    {path:'scratch/new',bytes:utf8.encode('rejected')}],before.revision,'mixed-operation',()=>undefined);
  assert.equal(receipt.status,'PARTIAL');
  assert.deepEqual(receipt.committed,['main.pjs']);
  assert.equal(receipt.uncertainPaths,undefined);
  assert.equal(f.nativeWrites(),1);
  assert.equal(f.store.attempts,1);
  assert.deepEqual(f.nativeFiles['main.pjs'],utf8.encode('committed'));
  const local=await f.vfs.localView();
  assert.ok(!local.files.some(file=>file.path==='scratch/new'));
  assert.deepEqual(await local.read('scratch/previous'),utf8.encode('retained'));
  const keys=(await f.store.list()).filter(k=>k.includes(':journal:'));
  const journals=await Promise.all(keys.map(k=>f.store.get<{gatewayOperationId?:string;state:string;committed?:string[];uncertainPaths?:string[]}>(k)));
  const original=journals.find(j=>j?.gatewayOperationId==='mixed-operation');
  assert.equal(original?.state,'PARTIAL');
  assert.deepEqual(original?.committed,['main.pjs']);
  assert.equal(original?.uncertainPaths,undefined);
});
