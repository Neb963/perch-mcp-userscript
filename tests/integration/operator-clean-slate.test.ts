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
