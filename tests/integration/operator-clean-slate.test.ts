import test from "node:test";
import assert from "node:assert/strict";
import {createCapacityHarness} from "./gateway-capacity-harness.js";

const admin="/api/v1/admin";
const enabled={
  DEVELOPMENT_CONTRACT_V2_ENABLED:"true",
  DEVELOPMENT_CONTRACT_V2_EXECUTION_ENABLED:"true",
  BINARY_PAYLOADS_ENABLED:"true",
  CANONICAL_STORAGE_MODE:"prepare",
};
test("explicit old-configuration deletion revokes v1 authority and permits fresh v2 projects", {timeout:60000},async()=>{
  const h=await createCapacityHarness(0,enabled);
  try{
    const old=await h.request(admin+"/workspaces",{label:"Previous project"});
    const legacyAgent=await h.request(admin+"/agents",{label:"Previous agent",workspaceId:old.id});
    const snapshot=await h.get(admin+"/legacy");
    assert.equal(snapshot.legacyWorkspaces,1);
    assert.equal(snapshot.legacyConnectors,1);
    assert.equal(snapshot.canDelete,true);
    await assert.rejects(
      h.request(admin+"/legacy/reset",{expectedRevision:snapshot.expectedRevision,
        confirm:"DELETE_EVERYTHING"}),
      /APPROVAL_REQUIRED/);
    assert.equal((await h.get(admin+"/legacy")).legacyWorkspaces,1);
    await assert.rejects(
      h.request(admin+"/legacy/reset",{expectedRevision:Number(snapshot.expectedRevision)-1,
        confirm:"DELETE_LEGACY_CONFIGURATION"}),
      /STALE_REVISION/);
    const wiped=await h.request(admin+"/legacy/reset",{
      expectedRevision:snapshot.expectedRevision,confirm:"DELETE_LEGACY_CONFIGURATION"});
    assert.equal(wiped.deletedWorkspaces,1);
    assert.equal(wiped.deletedConnectors,1);
    assert.equal(wiped.assignmentContractVersion,2);
    assert.equal(wiped.historicalOperationEvidenceRetained,true);
    const newSnapshot=await h.get(admin+"/legacy");
    assert.equal(newSnapshot.legacyWorkspaces,0);
    assert.equal(newSnapshot.legacyConnectors,0);
    const oldList=await h.get(admin+"/workspaces");
    assert.equal((oldList.items as unknown[]).length,0);
    const newList=await h.get(admin+"/connectors");
    assert.equal((newList.items as unknown[]).length,0);
    assert.equal((await h.get(admin+"/state")).assignmentContractVersion,2);
    const created=await h.request(admin+"/workspaces",{
      contractVersion:2,label:"Fresh project"});
    assert.equal(created.contractVersion,2);
    const c=await h.request(admin+"/connectors",{
      expectedRevision:(await h.get(admin+"/state")).revision,label:"ChatGPT"});
    assert.equal(c.contractVersion,2);
    // An unbound, unassigned v2 record may be deleted without modifying source.
    const removedWorkspace=await h.request(admin+"/workspaces/"+created.id+"/delete",{
      expectedRevision:created.revision,confirm:"DELETE_WORKSPACE"});
    assert.equal(removedWorkspace.deleted,true);
    const removedConnector=await h.request(admin+"/connectors/"+c.id+"/delete",{
      expectedRevision:c.revision,confirm:"DELETE_CONNECTOR"});
    assert.equal(removedConnector.deleted,true);
    assert.equal((await h.get(admin+"/workspaces")).items instanceof Array,true);
    assert.equal(((await h.get(admin+"/workspaces")).items as unknown[]).length,0);
    assert.equal(((await h.get(admin+"/connectors")).items as unknown[]).length,0);
    assert.ok(legacyAgent.id);
  }finally{await h.close();}
});

test("an assigned or bound v2 Workspace cannot be deleted, and an assigned Connector cannot be deleted",{timeout:60000},async()=>{
  const h=await createCapacityHarness(0,enabled);
  try{
    const connector=await h.request(admin+"/connectors",{
      expectedRevision:(await h.get(admin+"/state")).revision,label:"Attached"});
    const w=await h.request(admin+"/workspaces",{
      contractVersion:2,label:"Protected",connectorId:connector.id,
      expectedConnectorRevision:connector.revision});
    await assert.rejects(h.request(admin+"/workspaces/"+w.id+"/delete",{
      expectedRevision:w.revision,confirm:"DELETE_WORKSPACE"}),/TRANSITION_BLOCKED/);
    await assert.rejects(h.request(admin+"/connectors/"+connector.id+"/delete",{
      expectedRevision:connector.revision,confirm:"DELETE_CONNECTOR"}),/TRANSITION_BLOCKED/);
    assert.equal(((await h.get(admin+"/workspaces")).items as unknown[]).length,1);
    assert.equal(((await h.get(admin+"/connectors")).items as unknown[]).length,1);
  }finally{await h.close();}
});

test("explicit uncertain legacy retirement revokes old access, retains evidence and leaves v2 independent",
  {timeout:60000},async()=>{
  const h=await createCapacityHarness(1,enabled);
  try{
    const old=h.fixtures[0]!;
    const operation=await h.admit(old,"write",
      {path:"main.pjs",content:"synthetic interrupted edit"},true,["WRITE_SOURCE"]);
    const operationId=String(operation.operationId);
    await h.browser(old,"poll",{waitMs:0});
    await h.browser(old,"reply",{operationId,phase:"RUNNING"});
    const preview=await h.get(admin+"/legacy");
    assert.equal(preview.legacyWorkspaces,1);
    assert.equal(preview.blockedWorkspaces,1);
    assert.equal(preview.canDelete,false);
    assert.equal(preview.canRetireWithAcknowledgement,true);
    await assert.rejects(h.request(admin+"/legacy/reset",{
      expectedRevision:preview.expectedRevision,
      confirm:"DELETE_LEGACY_CONFIGURATION"}),/TRANSITION_BLOCKED/);
    await assert.rejects(h.request(admin+"/legacy/reset",{
      expectedRevision:preview.expectedRevision,
      confirm:"DELETE_LEGACY_WITH_UNCERTAIN_EFFECTS"}),/APPROVAL_REQUIRED/);
    await assert.rejects(h.request(admin+"/legacy/reset",{
      expectedRevision:preview.expectedRevision,
      confirm:"DELETE_LEGACY_WITH_UNCERTAIN_EFFECTS",
      acknowledgeUncertainEffects:"yes"}),/INVALID_INPUT/);
    const intent=crypto.randomUUID();
    const body={expectedRevision:preview.expectedRevision,
      confirm:"DELETE_LEGACY_WITH_UNCERTAIN_EFFECTS",
      acknowledgeUncertainEffects:true};
    const removed=await h.request(admin+"/legacy/reset",body,undefined,"POST",intent);
    assert.equal(removed.deletedWorkspaces,1);
    assert.equal(removed.deletedConnectors,1);
    assert.equal(removed.retiredUncertainWorkspaces,1);
    assert.equal(removed.historicalOperationEvidenceRetained,true);
    assert.deepEqual(await h.request(admin+"/legacy/reset",body,undefined,"POST",intent),removed,
      "A lost response must return the same original idempotency receipt");
    assert.equal((await h.get(admin+"/legacy")).legacyWorkspaces,0);
    assert.equal((await h.get(admin+"/legacy")).legacyConnectors,0);
    await assert.rejects(h.browser(old,"poll",{waitMs:0}),/NOT_FOUND|REVOKED|AUTH_REQUIRED/);
    const connector=await h.request(admin+"/connectors",{
      expectedRevision:(await h.get(admin+"/state")).revision,label:"ChatGPT"});
    const workspace=await h.request(admin+"/workspaces",{
      contractVersion:2,label:"Fresh v2",connectorId:connector.id,
      expectedConnectorRevision:connector.revision});
    assert.equal(workspace.contractVersion,2);
    assert.equal(connector.contractVersion,2);
    const proof=await h.executionRequest("/api/v1/tab/rebind-proof",{
      workspaceId:workspace.id,expectedRevision:workspace.revision,
      binding:old.binding,tabInstanceId:"new-editor",adapterVersion:"2"});
    const bound=await h.request(admin+"/workspaces/"+workspace.id+"/rebind",{
      expectedRevision:workspace.revision,expectedConnectorRevision:connector.revision,
      binding:old.binding,bindingProof:proof.proof});
    assert.equal((bound.binding as {generatorId:string}|null)?.generatorId,old.binding.generatorId,
      "Retired v1 writer reservation must not block binding a fresh v2 Workspace");
    assert.equal((await h.get(admin+"/state")).assignmentContractVersion,2);
    assert.equal(((await h.get(admin+"/workspaces")).items as unknown[]).length,1);
  }finally{await h.close();}
});
