import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {createBrowserFixture} from './firefox-harness.js';

test('REM-R14 packaged Firefox retries the original completion after owner Pause, Grant revocation and restart', {timeout:110_000},async()=>{
  let blocked=true;
  const submitted:unknown[]=[];
  const h=await createBrowserFixture({packagedWorker:true,failCompletion(receipt){submitted.push(receipt);return blocked;}});
  const waitUntil=async(check:()=>boolean|Promise<boolean>,message:string)=>{
    const expires=Date.now()+25_000;
    while(!await check()){
      assert.ok(Date.now()<expires,message);
      await delay(100);
    }
  };
  try{
    assert.ok((await h.getExtensionMeta()).permissions.includes('alarms'));
    assert.match((await h.activateInManager()).activeState,/^Active/);
    await h.openEditor();
    await h.clickLauncherAndPair();
    await h.approvePairingInManager();
    const assignment=await h.setupDevelopmentAssignment();
    await h.openEditor();
    const connected=await h.waitForConnected(15_000,assignment.workspaceId);
    const operationKey=`k2.${Date.now()}.${randomUUID()}`;
    const admission=await h.mcpCall(assignment.connectorId,assignment.accessToken,'batch',{
      target:assignment.target,operationKey,waitMs:0,timeoutMs:60_000,
      actions:[{id:'one-write',tool:'write',args:{files:[
        {path:'scratch/held-completion.txt',encoding:'utf8',content:'synthetic-held-completion',ifAbsent:true},
      ]}}],
    });
    const operationId=admission.structuredContent.operationId;
    assert.ok(typeof operationId==='string'&&operationId.length>0,JSON.stringify(admission));
    await waitUntil(()=>submitted.length>0,'Firefox did not persist and submit the original completion');
    const original=submitted[0] as Record<string,unknown>;
    assert.equal(original.operationId,operationId);
    assert.equal(original.epoch,connected.epoch);
    assert.equal(original.phase,'SUCCEEDED');
    assert.equal((original.result as Record<string,unknown>).effectState,'VERIFIED');
    assert.deepEqual(Object.keys(original).sort(),['documentDigest','epoch','intentDigest','operationId','phase','result','tabInstanceId','workspaceId']);
    const workspaces=await h.mf.getDurableObjectNamespace('WORKSPACES');
    const workspace=workspaces.get(workspaces.idFromName(assignment.workspaceId));
    const status=async()=>{
      const response=await workspace.fetch('https://internal/internal/status',{
        method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({workspaceId:assignment.workspaceId,operationId}),
      });
      assert.equal(response.status,200);
      return await response.json() as {operationId:string;phase:string};
    };
    assert.equal((await status()).phase,'RUNNING');
    await h.openManager();
    await h.evalPage('document.getElementById("deactivate").click();');
    await waitUntil(async()=>/^Inactive/.test(await h.evalPage<string>('return document.getElementById("state").textContent;')),
      'Firefox did not acknowledge owner Pause');
    const grants=(await h.adminRequest('GET','/api/v1/admin/grants')).items as Array<Record<string,unknown>>;
    const grant=grants.find(item=>item.id===assignment.grantId);
    assert.ok(grant);
    assert.equal((await h.adminRequest('POST','/api/v1/admin/grants/'+grant.id+'/revoke',{expectedRevision:grant.revision})).state,'revoked');
    let beforeRestart=0;
    await h.restartBrowser(()=>{beforeRestart=submitted.length;blocked=false;});
    await waitUntil(async()=>submitted.length>beforeRestart&&['SUCCEEDED','UNKNOWN'].includes((await status()).phase),
      'The restarted background did not retry the original completion');
    const settled=await status();
    assert.equal(settled.operationId,operationId);
    assert.equal(settled.phase,'SUCCEEDED');
    for(const receipt of submitted)assert.deepEqual(receipt,original);
  }finally{await h.close();}
});
