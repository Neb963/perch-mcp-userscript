import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createCapacityHarness} from './gateway-capacity-harness.js';

const admin='/api/v1/admin';

test('UI-LIB-01 v2 fresh installation refuses legacy Resource authoring without lazy initialization', async()=>{
  const h=await createCapacityHarness(0,{DEVELOPMENT_CONTRACT_V2_ENABLED:'true'});
  try {
    const state=await h.get(admin+'/state');
    await h.request(admin+'/connectors',{expectedRevision:state.revision,label:'Clean v2 Connector'});
    const pairing=h.syntheticPairing();
    const denied=async(path:string, expectedCode:string, expectedStatus:number)=>{
      const response=await h.mf.dispatchFetch('https://capacity.test'+path,{
        headers:{Authorization:'Bearer '+pairing.adminCredential},
      });
      assert.equal(response.status,expectedStatus);
      const body=await response.json() as {code?:string};
      assert.equal(body.code,expectedCode);
    };
    await denied(admin+'/resources','UPGRADE_REQUIRED',410);
    await denied(admin+'/resources/export','NOT_FOUND',404);
    await assert.rejects(h.request(admin+'/resources/import',{expectedRevision:1,items:[]}),/UPGRADE_REQUIRED/);
    await denied(admin+'/resources/export','NOT_FOUND',404);
    const retiredInternal=await h.registry.fetch('https://internal/internal/resource-tool',{
      method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({tool:'list_skills',args:{}}),
    });
    assert.equal(retiredInternal.status,404);
  } finally {await h.close();}
});

test('UI-LIB-01 historical Resource bytes remain exportable but no longer mutable after v2 adoption',async()=>{
  const h=await createCapacityHarness(0,{DEVELOPMENT_CONTRACT_V2_ENABLED:'true'},{entryPoint:'tests/fixtures/optimization-fault-runtime.ts'});
  try {
    await h.internal(h.registry,'/__fixture_seed_library',{resources:[
      {id:'historical-skill',kind:'skill',body:'# Archived\n\nRetained custom skill.',provenance:'Synthetic historical archive',license:'test'},
    ]});
    const state=await h.get(admin+'/state');
    await h.request(admin+'/connectors',{expectedRevision:state.revision,label:'v2'});
    const pairing=h.syntheticPairing();
    const response=await h.mf.dispatchFetch('https://capacity.test'+admin+'/resources/export',{
      headers:{Authorization:'Bearer '+pairing.adminCredential},
    });
    assert.equal(response.status,200);
    assert.equal(response.headers.get('content-type'),'application/zip');
    const bytes=new Uint8Array(await response.arrayBuffer());
    assert.ok(bytes.length>80);
    assert.equal(bytes[0],80);
    assert.equal(bytes[1],75);
    const denial=await h.mf.dispatchFetch('https://capacity.test'+admin+'/resources',{
      headers:{Authorization:'Bearer '+pairing.adminCredential},
    });
    assert.equal(denial.status,410);
    assert.equal((await denial.json() as {code?:string}).code,'UPGRADE_REQUIRED');
    await assert.rejects(h.request(admin+'/resources/import',{expectedRevision:1,items:[]}),/UPGRADE_REQUIRED/);
    await assert.rejects(h.request(admin+'/resources/assign',{expectedRevision:1,resourceId:'historical-skill',scopeType:'global',enabled:true}),/UPGRADE_REQUIRED/);
  } finally {await h.close();}
});

test('SYS-005 retired tab music and child-permit routes return 404 without mutating state', async()=>{
  const h=await createCapacityHarness(1,{DEVELOPMENT_CONTRACT_V2_ENABLED:'true'});
  try {
    const f=h.fixtures[0]!;
    for (const path of ['/api/v1/tab/music','/api/v1/tab/music-result','/api/v1/tab/permit']) {
      const response=await h.mf.dispatchFetch('https://capacity.test'+path,{
        method:'POST',
        headers:{Authorization:'Bearer '+String(f.lease.leaseCredential),'Content-Type':'application/json'},
        body:JSON.stringify({workspaceId:f.workspaceId,epoch:f.lease.epoch,tabInstanceId:f.lease.tabInstanceId}),
      });
      assert.equal(response.status,404,path);
      assert.equal((await response.json() as {code?:string}).code,'NOT_FOUND',path);
    }
  } finally {await h.close();}
});
