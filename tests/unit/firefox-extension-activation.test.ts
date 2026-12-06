import { test } from "node:test";
import assert from "node:assert/strict";
import { MemoryStore } from "../../apps/extension/src/storage.js";
import { ExtensionActivation,ACTIVATION_KEY,INSTALLATION_KEY } from "../../apps/extension/src/activation.js";

const ack={legacyUserscriptStopped:true,existingEffectsReconciled:true,
  freshPairingAccepted:true} as const;
const id="bfe9a591-06a3-47d2-bf65-1f0a47719bcc";
test("operator activation defaults off, requires explicit owner acknowledgements",async()=>{
  const s=new MemoryStore(),activation=new ExtensionActivation(s);
  assert.deepEqual(await activation.status(),{
    revision:0,enabled:false,hasInstallationId:false,mode:"UNINITIALIZED"});
  await assert.rejects(()=>activation.assertActive(),/not owner-activated/);
  await assert.rejects(()=>activation.transition("activate",0,id),/acknowledgements/);
  assert.equal(await s.get(INSTALLATION_KEY),undefined);
  const active=await activation.transition("activate",0,id,ack);
  assert.deepEqual(active,{revision:1,enabled:true,
    hasInstallationId:true,mode:"ACTIVE"});
  const firstId=await s.get<string>(INSTALLATION_KEY);
  assert.match(firstId!,/^[a-f0-9-]{36}$/);
  assert.equal(await activation.assertActive(),firstId);
  assert.deepEqual(await activation.transition("activate",0,id,ack),active);
  await assert.rejects(()=>activation.transition("activate",0,crypto.randomUUID(),ack),
    /revision changed/);
  const disabled=await activation.transition("deactivate",1,crypto.randomUUID());
  assert.equal(disabled.enabled,false);
  assert.equal(await s.get(INSTALLATION_KEY),firstId);
  await assert.rejects(()=>activation.assertActive(),/not owner-activated/);
  const resumed=await activation.transition("activate",2,crypto.randomUUID(),ack);
  assert.equal(resumed.enabled,true);
  assert.equal(await s.get(INSTALLATION_KEY),firstId);
});

test("lost activation store ack reconciles exact intent without regenerating identity",async()=>{
  class LostAck extends MemoryStore {
    override async set<T>(key:string,value:T):Promise<void>{
      await super.set(key,value);
      throw new Error("ACK_LOST");
    }
  }
  const store=new LostAck();
  const activation=new ExtensionActivation(store);
  await activation.transition("activate",0,id,ack);
  const identity=await store.get<string>(INSTALLATION_KEY);
  assert.equal((await activation.status()).revision,1);
  assert.equal(await activation.assertActive(),identity);
});

test("identity loss and corrupted activation records fail closed",async()=>{
  const store=new MemoryStore(),activation=new ExtensionActivation(store);
  await activation.transition("activate",0,id,ack);
  await store.delete(INSTALLATION_KEY);
  await assert.rejects(()=>activation.status(),/identity changed or was lost/);
  await assert.rejects(()=>activation.transition("activate",1,crypto.randomUUID(),ack),
    /identity changed or disappeared/);
  await store.set(INSTALLATION_KEY,"bad");
  await assert.rejects(()=>activation.status(),/identity is corrupt/);
  await store.set(ACTIVATION_KEY,{enabled:true,revision:999});
  await assert.rejects(()=>activation.status(),/record/);
});

test("concurrent options pages serialize activation revision without lost update",async()=>{
  const store=new MemoryStore(),activation=new ExtensionActivation(store);
  const results=await Promise.allSettled([
    activation.transition("activate",0,id,ack),
    activation.transition("activate",0,crypto.randomUUID(),ack),
  ]);
  assert.equal(results.filter(r=>r.status==="fulfilled").length,1);
  assert.equal(results.filter(r=>r.status==="rejected").length,1);
  assert.equal((await activation.status()).revision,1);
});

test('REM-R67 a retained malformed installation enters authenticated recovery without replacing its identity or credentials',async()=>{
  const store=new MemoryStore(),activation=new ExtensionActivation(store);
  await activation.transition('activate',0,id,ack);
  const retained='aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
  const originalActivation={...await store.get<Record<string,unknown>>(ACTIVATION_KEY),installationId:retained};
  const originalPairing={browserInstallationId:retained,adminCredential:'retained synthetic credential'};
  await store.set(ACTIVATION_KEY,originalActivation);
  await store.set(INSTALLATION_KEY,retained);
  await store.set('perch:pairing',originalPairing);
  const restarted=new ExtensionActivation(store);
  assert.deepEqual(await restarted.status(),{revision:1,enabled:false,hasInstallationId:true,mode:'MIGRATION_REQUIRED'});
  await assert.rejects(restarted.assertActive(),{code:'IDENTITY_MIGRATION_REQUIRED'});
  await assert.rejects(restarted.transition('activate',1,crypto.randomUUID(),ack),{code:'IDENTITY_MIGRATION_REQUIRED'});
  assert.equal(await restarted.runWhileInactive(1,()=>store.get(INSTALLATION_KEY)),retained);
  assert.deepEqual(await store.get(ACTIVATION_KEY),originalActivation);
  assert.deepEqual(await store.get('perch:pairing'),originalPairing);
});
