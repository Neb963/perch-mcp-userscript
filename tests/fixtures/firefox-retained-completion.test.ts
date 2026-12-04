import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { createBrowserFixture, type BrowserFixture } from '../browser/firefox-harness.js';

const predecessorCommit='5f916c38d19e34a5fc739ded650c9690f37e50ab';
const predecessorTree='6d39ea0047796486ad68a60eb0f79bcc0cba1b53';
// The unmodified predecessor uses ZIP calendar fields derived from UTC.
const predecessorXpi='241bc0da7949933d0d5f519fc1986e0d2362bea40169f6577e6e5b63eed752cb';
const predecessorWorker='4582e031323ff602c6a6e7393db2216ac677d96ce2cfe9a2933895499395dd52';
const predecessorKnowledge='428dc7dfc66755bc8831db099887750321fc3f5805eb1b5f1e8779d80aa34f10';
const sha=(bytes:Uint8Array)=>createHash('sha256').update(bytes).digest('hex');

async function bundles(directory:string,commit:string,tree:string){
  const release=JSON.parse(await readFile(join(directory,'RELEASE.json'),'utf8')) as {
    sourceCommit:string;sourceTree:string;sourceDirty:boolean;artifacts:{path:string;sha256:string;bytes:number}[];
  };
  assert.equal(release.sourceDirty,false);
  assert.equal(release.sourceCommit,commit);
  assert.equal(release.sourceTree,tree);
  const verify=async(name:string)=>{
    const path=join(directory,name),bytes=await readFile(path),digest=sha(bytes);
    assert.deepEqual(release.artifacts.filter(item=>item.path===name),[{path:name,sha256:digest,bytes:bytes.length}]);
    return {path,digest};
  };
  const [xpi,worker,knowledge]=await Promise.all([
    verify('perch-mcp-firefox.xpi'),verify('perch-mcp-cloudflare.zip'),verify('perch-agent-knowledge.zip'),
  ]);
  return {xpi,worker,knowledge,paths:{xpi:xpi.path,worker:worker.path}};
}

async function installedDigest(h:BrowserFixture){
  await h.setContext('chrome');
  try{
    const response=await h.marionette('WebDriver:ExecuteScript',{script:`
      const {AddonManager}=ChromeUtils.importESModule('resource://gre/modules/AddonManager.sys.mjs');
      return AddonManager.getAddonByID('perch-mcp@neb963.local').then(addon=>addon.getResourceURI('manifest.json').spec);`});
    const location=/^jar:(file:.+)!\/manifest\.json$/.exec(String(response.value));
    assert.ok(location,'Firefox must be using the actual packaged extension.');
    return sha(await readFile(fileURLToPath(location[1]!)));
  }finally{await h.setContext('content');}
}

async function awaitFixture<T>(read:()=>Promise<T|undefined>,message:string,ms:number){
  const deadline=performance.now()+ms;
  do{
    const value=await read();
    if(value!==undefined)return value;
    await delay(100);
  }while(performance.now()<deadline);
  return assert.fail(message);
}

type Receipt={operationId:string;phase:string;documentDigest:string;intentDigest:string;result:{effectState:string}};
type Ack={operationId:string;phase:string;observationAccepted?:boolean;terminalAccepted?:boolean;receiptDigest?:string};

test('REM-R15 retained Firefox completion survives both supported mixed packaged directions',{timeout:440_000},async t=>{
  const predecessor=process.env.PERCH_COMPLETION_PREDECESSOR_DIR;
  assert.ok(predecessor,'The pinned storage predecessor package directory is required.');
  const git=(ref:string)=>execFileSync('git',['rev-parse',ref],{encoding:'utf8'}).trim();
  const [old,current]=await Promise.all([bundles(predecessor,predecessorCommit,predecessorTree),
    bundles('dist',git('HEAD'),git('HEAD^{tree}'))]);
  assert.equal(old.xpi.digest,predecessorXpi);
  assert.equal(old.worker.digest,predecessorWorker);
  assert.equal(old.knowledge.digest,predecessorKnowledge);
  assert.notEqual(current.xpi.digest,old.xpi.digest);
  assert.notEqual(current.worker.digest,old.worker.digest);
  for(const [name,xpi,worker] of [
    ['predecessor Firefox and current Worker',old.xpi,current.worker],
    ['current Firefox and predecessor Worker',current.xpi,old.worker],
  ] as const)await t.test(name,{timeout:210_000},async()=>{
    let blocked=true;
    const receipts:Receipt[]=[],accepted:Ack[]=[];
    const h=await createBrowserFixture({packagePaths:current.paths,failCompletion(raw){
      receipts.push(raw as Receipt);
      return blocked;
    },dropCompletionAcknowledgement(raw){
      accepted.push(raw as Ack);
      return false;
    }});
    try{
      assert.equal(await installedDigest(h),current.xpi.digest);
      assert.match((await h.activateInManager()).activeState,/^Active/);
      await h.openEditor();
      await h.clickLauncherAndPair();
      await h.approvePairingInManager();
      const assignment=await h.setupDevelopmentAssignment();
      await h.openEditor();
      await h.waitForConnected(15_000,assignment.workspaceId);
      const admitted=await h.mcpCall(assignment.connectorId,assignment.accessToken,'batch',{
        target:assignment.target,operationKey:`k2.${Date.now()}.${randomUUID()}`,waitMs:0,timeoutMs:20_000,
        actions:[{id:'one-synthetic-write',tool:'write',args:{files:[{
          path:'scratch/mixed-completion.txt',encoding:'utf8',content:'synthetic completion',ifAbsent:true,
        }]}}],
      });
      const operationId=admitted.structuredContent.operationId;
      assert.equal(typeof operationId,'string');
      const original=await awaitFixture(async()=>receipts.find(row=>row.operationId===operationId),
        'The original Firefox receipt was never retained.',25_000);
      assert.equal(original.phase,'SUCCEEDED');
      assert.equal(original.result.effectState,'VERIFIED');
      const workspacePath='/api/v1/admin/workspaces/'+assignment.workspaceId;
      const readStatus=async()=>{
        const ns=await h.mf.getDurableObjectNamespace('WORKSPACES');
        const workspace=ns.get(ns.idFromName(assignment.workspaceId));
        const result=await workspace.fetch('https://internal/internal/status',{
          method:'POST',headers:{'Content-Type':'application/json'},
          body:JSON.stringify({workspaceId:assignment.workspaceId,operationId}),
        });
        assert.equal(result.status,200);
        const status=await result.json() as {operationId:string;phase:string;data:unknown};
        return {operationId:status.operationId,phase:status.phase,data:status.data};
      };
      const canonical=await awaitFixture(async()=>{
        const status=await readStatus();
        return status.phase==='UNKNOWN'?status:undefined;
      },'The original Worker did not retain the deadline UNKNOWN.',35_000);
      await h.openManager();
      await h.evalPage('document.getElementById("deactivate").click();');
      await awaitFixture(async()=>/^Inactive/.test(await h.evalPage<string>('return document.getElementById("state").textContent;'))?true:undefined,
        'Firefox Setup did not acknowledge Pause.',20_000);
      const grants=(await h.adminRequest('GET','/api/v1/admin/grants')).items as {id:string;revision:number}[];
      const grant=grants.find(item=>item.id===assignment.grantId);
      assert.ok(grant);
      assert.equal((await h.adminRequest('POST','/api/v1/admin/grants/'+grant.id+'/revoke',{expectedRevision:grant.revision})).state,'revoked');
      await h.replacePackages({xpi:xpi.path,worker:worker.path});
      assert.equal(await installedDigest(h),xpi.digest);
      assert.deepEqual(await readStatus(),canonical);
      blocked=false;
      const ack=await awaitFixture(async()=>accepted.find(row=>row.operationId===operationId&&row.observationAccepted===true),
        'The mixed pair did not accept the retained completion.',75_000);
      assert.equal(ack.phase,original.phase);
      assert.equal(ack.terminalAccepted,false);
      assert.match(ack.receiptDigest??'',/^(v2:)?[a-f0-9]{64}$/);
      await h.replacePackages(current.paths);
      assert.equal(await installedDigest(h),current.xpi.digest);
      const recovered=await h.adminRequest('GET',workspacePath+'/recovery?operationId='+operationId+
        '&receiptDigest='+encodeURIComponent(ack.receiptDigest!));
      assert.deepEqual(recovered.result,original.result);
      const final=await readStatus();
      assert.deepEqual(final,canonical);
      assert.ok(receipts.length>=2);
      for(const row of receipts)assert.deepEqual(row,original);
      console.log(JSON.stringify({fixture:'retained-mixed-completion',direction:name,xpiSha256:xpi.digest,
        workerZipSha256:worker.digest,returnedXpiSha256:current.xpi.digest,returnedWorkerZipSha256:current.worker.digest}));
    }finally{await h.close();}
  });
});
