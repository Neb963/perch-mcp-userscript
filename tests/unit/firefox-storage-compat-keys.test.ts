import {test} from "node:test";
import assert from "node:assert/strict";
import {physicalLocalKey,logicalLocalKey,
 type VerifiedAliasRoot} from "../../apps/extension/src/storage-compat-keys.js";
const base="perch:binding-v2:aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa:wsA:2:3:"+
  "b".repeat(64);
const current:VerifiedAliasRoot={epochPrefix:base+":epoch:7",epoch:7};
const older:VerifiedAliasRoot={epochPrefix:base+":epoch:6",epoch:6};
test("legacy local lifecycle/manager/artifact/operation keys map to current verified Binding",()=>{
  for(const key of [
    "perch:artifact:11111111-1111-1111-1111-111111111111",
    "perch:artifacts:manifest:some:uuid",
    "perch:manager-draft:v2:foo:docA",
    "perch:operation:wsA:uuid","perch:workspace:wsA:journal:uuid",
  ]){
    const physical=physicalLocalKey(key,current);
    assert.match(physical,/^perch:binding-v2:/);
    assert.ok(physical.includes(":epoch:7:compat:"));
    assert.equal(logicalLocalKey(physical,current),key);
    assert.equal(logicalLocalKey(physical,older),undefined);
  }
});
test("operator transition receipts never enter a Binding-scoped alias",()=>{
  const key="perch:manager-transition:"+("a".repeat(64))+":11111111-1111-4111-8111-111111111111";
  assert.equal(physicalLocalKey(key,undefined),key);
  assert.equal(physicalLocalKey(key,current),key);
  assert.equal(logicalLocalKey(key,current),key);
  // The independent privileged broker enforces pairing and an exact
  // receipt grammar; this mapper cannot confer authorization.
});
test("lifecycle Holds and signing provenance are stable across same-Binding epoch rotations",()=>{
  for(const key of ["perch:lifecycle:effect-uuid",
    "perch:backup-signing-key:aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"]){
    const physical=physicalLocalKey(key,current);
    assert.equal(physical,physicalLocalKey(key,older));
    assert.ok(physical.includes(":epoch:1:compat:"));
    assert.equal(logicalLocalKey(physical,current),
      key.startsWith("perch:lifecycle:")?key:undefined);
    assert.equal(logicalLocalKey(physical,older),
      key.startsWith("perch:lifecycle:")?key:undefined);
  }
});
test("no claimed scope yields no local access or adoption of global legacy records",()=>{
  for(const key of ["perch:lifecycle:uuid","perch:artifact:uuid",
    "perch:manager-draft:v2:key:doc"]){
    assert.throws(()=>physicalLocalKey(key,undefined),/Bind the exact/);
  }
  assert.equal(physicalLocalKey("perch:pairing",undefined),"perch:pairing");
  assert.equal(logicalLocalKey("perch:pairing",undefined),"perch:pairing");
  assert.equal(logicalLocalKey(base+":epoch:6:compat:lifecycle:old",undefined),undefined);
});
test("malformed forged alias scope is not accepted even though content never authorizes itself",()=>{
  for(const bad of [
    {...current,epoch:6},
    {epochPrefix:"perch:fake:scope",epoch:7},
    {...current,epoch:0},
  ]){
    assert.throws(()=>physicalLocalKey("perch:artifact:a",bad));
  }
  const huge="perch:manager-draft:v2:"+("a".repeat(450))+":doc";
  assert.throws(()=>physicalLocalKey(huge,current),/exceeds bounds/);
});
