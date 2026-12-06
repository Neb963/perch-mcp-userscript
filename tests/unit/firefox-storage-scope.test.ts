import { test } from "node:test";
import assert from "node:assert/strict";
import { classifyScopedKey,filterScopedKeys,
  type VerifiedStorageScope } from "../../apps/extension/src/storage-scope.js";

const own="aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
const hash="b".repeat(64);
const scope:VerifiedStorageScope={pairingInstanceId:'fixture-pairing',
  installationId:own,workspaceId:"workspaceA",connectorId:"connectorA",
  assignmentGeneration:3,bindingGeneration:5,bindingRevision:5,
  epoch:7,nativeIdentityDigest:hash,
  permissions:["READ_SOURCE","WRITE_SOURCE"],expiresAt:Date.now()+30_000,
  tabId:91,documentId:"document-of-tab-91",
};
const key=(installation=own,workspace="workspaceA",assignment=3,binding=5,
  identity=hash,epoch=7,suffix="journal:intent")=>
  `perch:binding-v2:${installation}:${workspace}:${assignment}:${binding}:${identity}:epoch:${epoch}:${suffix}`;

test("current exact Connector/Workspace/Binding/Epoch can read and mutate its own namespace",()=>{
  for(const op of ["get","set","delete"] as const)
    assert.equal(classifyScopedKey(key(),op,scope),"current");
  assert.equal(classifyScopedKey(key(own,"workspaceA",3,5,hash,7,"root:checkpoint:abc"),
    "get",scope),"current");
  assert.equal(classifyScopedKey("perch:autoconnect-stop:workspaceA","set",scope),"deny");
});

test("foreign installations, Workspaces, Assignments, Bindings and identity digests deny all operations",()=>{
  for(const alien of [
    key("cccccccc-cccc-cccc-cccc-cccccccccccc"),
    key(own,"workspaceB"),key(own,"workspaceA",4),
    key(own,"workspaceA",3,6),key(own,"workspaceA",3,5,"c".repeat(64)),
    key(own,"workspaceA",3,5,hash,8),
    "perch:operation:workspaceB:op", "perch:workspace:workspaceB:journal",
    "perch:autoconnect-stop:workspaceB","perch:binding-v2:broken",
    "perch:extension:activation",
  ])for(const op of ["get","set","delete"] as const)
    assert.equal(classifyScopedKey(alien,op,scope),"deny",alien+" "+op);
});

test("retained old Epoch Holds/checkpoints are readable but never rewritten",()=>{
  for(const suffix of ["journal:held","stage:partial","root:checkpoint:abc","chunk:"+hash+":4"]){
    const historical=key(own,"workspaceA",3,5,hash,6,suffix);
    assert.equal(classifyScopedKey(historical,"get",scope),"historical-read");
    assert.equal(classifyScopedKey(historical,"set",scope),"deny");
    assert.equal(classifyScopedKey(historical,"delete",scope),"deny");
  }
  // Retired Binding generation requires a separate privileged operator path.
  assert.equal(classifyScopedKey(key(own,"workspaceA",3,4,hash,6),"get",scope),"deny");
});

test("READ_SOURCE-only scopes cannot modify current writes but preserve exact reads",()=>{
  const reader={...scope,permissions:["READ_SOURCE"]};
  assert.equal(classifyScopedKey(key(),"get",reader),"current");
  assert.equal(classifyScopedKey(key(),"set",reader),"deny");
  assert.equal(classifyScopedKey(key(),"delete",reader),"deny");
});

test("revoked READ_SOURCE permission blocks current and historical data, including metadata",()=>{
  const revoked={...scope,permissions:[]};
  for(const input of [key(),key(own,"workspaceA",3,5,hash,6)])
    for(const op of ["get","set","delete"] as const)
      assert.equal(classifyScopedKey(input,op,revoked),"deny");
  assert.deepEqual(filterScopedKeys([key(),key(own,"workspaceA",3,5,hash,6)],
    revoked),[]);
});

test("no scope, expired authority, unknown future key namespace and invalid encodings deny by default",()=>{
  const keys=[key(),key(own,"workspaceB"),"perch:operation:workspaceA:1"];
  for(const input of keys)assert.equal(classifyScopedKey(input,"get",null),"deny");
  assert.equal(classifyScopedKey(key(),"get",{...scope,expiresAt:Date.now()-1}),"deny");
  for(const bad of ["perch:future-store:all","perch:lifecycle:abc","perch:artifact:uuid",
    "perch:manager-draft:v2:abc","perch:binding-v2:"+own+":workspaceA:+3:5:"+hash+":epoch:7:journal:x",
    "perch:binding-v2:"+own+":workspaceA:3:5:"+hash+":epoch:0:journal:x",
    "foreign:key"]){
    assert.equal(classifyScopedKey(bad,"get",scope),"deny",bad);
  }
});

test("metadata enumeration reveals only own current and historical scope, never another Connector",()=>{
  const list=[key(),key(own,"workspaceB"),key(own,"workspaceA",4),
    key(own,"workspaceA",3,5,hash,6),key(own,"workspaceA",3,5,hash,8),
    "perch:pairing","perch:installation-id","perch:extension:activation",
    "perch:manager-draft:v2:private","perch:autoconnect-stop:workspaceA",
    "perch:autoconnect-stop:workspaceB", "perch:fetch-approved-hosts"];
  assert.deepEqual(filterScopedKeys(list,scope),[
    key(),key(own,"workspaceA",3,5,hash,6),
    "perch:fetch-approved-hosts",
  ]);
  assert.deepEqual(filterScopedKeys(list,null),["perch:fetch-approved-hosts"]);
});

test("Workspace-only legacy bytes and names remain quarantined even after reassignment",()=>{
  const legacy=["perch:workspace:workspaceA:journal","perch:operation:workspaceA:op"];
  for(const current of [scope,{...scope,connectorId:"connectorB",assignmentGeneration:4}]){
    for(const input of legacy)for(const op of ["get","set","delete","list"] as const)
      assert.equal(classifyScopedKey(input,op,current),"deny");
    assert.deepEqual(filterScopedKeys(legacy,current),[]);
  }
});

test('REM-R40 retired and unrecognized compatibility aliases have no generic storage authority',()=>{
  for(const suffix of ['compat:workspace:workspaceA:old','compat:artifact:old','compat:manager-draft:v2:old']){
    const retired=key(own,'workspaceA',3,5,hash,6,suffix);
    const current=key(own,'workspaceA',3,5,hash,7,suffix);
    for(const action of ['get','list','set','delete'] as const){
      assert.equal(classifyScopedKey(retired,action,scope),'deny');
      assert.equal(classifyScopedKey(current,action,scope),'current');
    }
    assert.deepEqual(filterScopedKeys([retired,current],scope),[current]);
  }
  for(const suffix of ['compat:extension:pairing','compat:unrecognized:persistent','compat:backup-signing-key:'+own]){
    const hidden=key(own,'workspaceA',3,5,hash,7,suffix);
    for(const action of ['get','list','set','delete'] as const)assert.equal(classifyScopedKey(hidden,action,scope),'deny');
  }
  assert.equal(classifyScopedKey(key(own,'workspaceA',3,5,hash,1,'compat:lifecycle:hold'),'get',scope),'current');
});

test("operator install signing key is neither foreign-accessible nor a wildcard for metadata",()=>{
  const signer=key(own,"workspaceA",3,5,hash,1,"compat:backup-signing-key:"+own);
  for(const op of ["get","set","delete","list"] as const)assert.equal(classifyScopedKey(signer,op,scope),"deny");
  assert.deepEqual(filterScopedKeys([signer],scope),[]);
  assert.equal(classifyScopedKey("perch:backup-signing-key:"+own,"get",scope),"deny");
  assert.equal(classifyScopedKey("perch:backup-signing-key:other","get",scope),"deny");
  assert.equal(classifyScopedKey("perch:backup-signing-key:"+own,"get",null),"deny");
});

test("normal storage operations cannot create, replace or delete an Epoch fence",()=>{
  for(const epoch of [6,7,8])for(const op of ["set","delete"] as const)
    assert.equal(classifyScopedKey(key(own,"workspaceA",3,5,hash,epoch,"superseded"),op,scope),"deny");
});
