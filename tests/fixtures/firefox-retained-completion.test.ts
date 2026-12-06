import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { createBrowserFixture, DEVELOPMENT_PERMISSIONS, type BrowserFixture } from '../browser/firefox-harness.js';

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


type ProtectedCompletion={version:number;attempts:number;dueAt:number;metadataReserve?:string;
  original:Record<string,unknown>;terminal:Record<string,unknown>;terminalDigest:string;
  acceptance?:Ack;projected?:boolean;late?:{terminal:Record<string,unknown>;terminalDigest:string;acceptance?:Ack}};

// Fixture-only read of the exact synthetic Operation, using Firefox's actual
// extension-origin IDB. Do not write, export the signing key or read other values.
async function protectedCompletion(h:BrowserFixture,workspaceId:string,epoch:number,operationId:string){
  await h.openManager();
  const raw=await h.evalPage<string>(`return new Promise((resolve,reject)=>{
    const open=window.indexedDB.open('perch-mcp-extension-v1',1);
    open.onupgradeneeded=()=>{open.transaction.abort();reject(Error('Missing retained profile'));};
    open.onerror=()=>reject(Error('Cannot open retained profile'));
    open.onsuccess=()=>{
      const db=open.result,tx=db.transaction('entries','readonly'),entries=tx.objectStore('entries');
      const keys=entries.getAllKeys(undefined,4097);
      let result='';
      keys.onsuccess=()=>{
        if(keys.result.length>4096){tx.abort();return;}
        const suffix=':epoch:'+${JSON.stringify(epoch)}+':compat:completion:'+${JSON.stringify(operationId)};
        const matches=keys.result.filter(key=>typeof key==='string'&&
          key.startsWith('perch:binding-v2:')&&key.split(':')[3]===${JSON.stringify(workspaceId)}&&key.endsWith(suffix));
        if(matches.length!==1){tx.abort();return;}
        const key=matches[0],get=entries.get(key);
        get.onsuccess=()=>{result=JSON.stringify(get.result?.value);};
      };
      tx.oncomplete=()=>{db.close();resolve(result);};
      tx.onabort=()=>{db.close();reject(Error('Exact protected completion unavailable'));};
    };
  });`);
  assert.ok(raw);
  return {digest:sha(Buffer.from(raw)),row:JSON.parse(raw) as ProtectedCompletion};
}

test('REM-R14 retained version-three late receipt is preserved by predecessor Firefox and settles after upgrade',
  {timeout:245_000},async()=>{
    const predecessor=process.env.PERCH_COMPLETION_PREDECESSOR_DIR;
    assert.ok(predecessor,'The pinned storage predecessor package directory is required.');
    const git=(ref:string)=>execFileSync('git',['rev-parse',ref],{encoding:'utf8'}).trim();
    const [old,current]=await Promise.all([bundles(predecessor,predecessorCommit,predecessorTree),
      bundles('dist',git('HEAD'),git('HEAD^{tree}'))]);
    assert.equal(old.xpi.digest,predecessorXpi);
    assert.equal(old.worker.digest,predecessorWorker);
    assert.equal(old.knowledge.digest,predecessorKnowledge);
    const identity={generatorId:'4242',slug:'fixture-gen',draftId:''};
    const before='animal\n  otter\n',after='protected synthetic Save\n',html='<p>hello</p>';
    const revision=(model:string)=>sha(Buffer.from(JSON.stringify([identity,[
      ['index.html',Buffer.byteLength(html),sha(Buffer.from(html))],
      ['main.pjs',Buffer.byteLength(model),sha(Buffer.from(model))],
    ]])));
    let blocked=true,saved=before,finishSave!:()=>void;
    const nativeReply=new Promise<void>(resolve=>{finishSave=resolve;});
    const writes:string[]=[],receipts:Receipt[]=[],acks:Ack[]=[];
    const h=await createBrowserFixture({packagePaths:current.paths,nativeSaveFixture:true,
      async servePublicFixture(request){
        if(request.method==='POST'&&request.path==='/fixture-native/save'){
          writes.push(request.body);saved=request.body;await nativeReply;
          return {status:200,type:'text/plain',body:'accepted'};
        }
        if(request.method==='POST'&&request.path==='/api/getGeneratorPageData'&&
          request.body===JSON.stringify({generatorName:identity.slug})&&!request.hasCredentials)
          return {status:200,type:'application/json',body:JSON.stringify({generator:{id:4242,name:identity.slug,
            modelText:saved,outputTemplate:html,srcManifest:{}}})};
        return {status:400,type:'text/plain',body:'Unexpected fixture request.'};
      },
      failCompletion(raw){
        const receipt=raw as Receipt;receipts.push(receipt);
        return receipt.phase!=='UNKNOWN'&&blocked;
      },
      dropCompletionAcknowledgement(raw){acks.push(raw as Ack);return false;},
    });
    try{
      assert.equal(await installedDigest(h),current.xpi.digest);
      await h.activateInManager();await h.openEditor();await h.clickLauncherAndPair();
      await h.approvePairingInManager();
      const dev=await h.setupDevelopmentAssignment([...DEVELOPMENT_PERMISSIONS,'SAVE']);
      await h.openEditor();
      const connected=await h.waitForConnected(15_000,dev.workspaceId);
      await h.evalPage(`window.userOwnsThisGenerator=true;
        window.userCanSaveThisGenerator=true;window.srcState.deleteFile('lib/mod.js');
        window.modelTextEditor.setValue(${JSON.stringify(after)});
        window.app.saveGenerator=async()=>{
          const response=await fetch('/fixture-native/save',{method:'POST',body:window.modelTextEditor.getValue()});
          if(!response.ok)throw Error('Synthetic native Save was not accepted');
        };`);
      const admitted=await h.mcpCall(dev.connectorId,dev.accessToken,'save_generator',{
        target:dev.target,operationKey:`k2.${Date.now()}.${randomUUID()}`,waitMs:0,timeoutMs:20_000,
        intendedSourceRevision:revision(after),expectedSavedRevision:revision(before),
      });
      const operationId=admitted.structuredContent.operationId;
      assert.ok(typeof operationId==='string');
      await awaitFixture(async()=>writes.length===1?true:undefined,'Original Save was not invoked.',25_000);
      const primaryAck=await awaitFixture(async()=>acks.find(ack=>ack.operationId===operationId&&ack.phase==='UNKNOWN'),
        'Recovered primary receipt was not acknowledged.',70_000);
      const status=async()=>{
        const ns=await h.mf.getDurableObjectNamespace('WORKSPACES');
        const response=await ns.get(ns.idFromName(dev.workspaceId)).fetch('https://internal/internal/status',{
          method:'POST',headers:{'Content-Type':'application/json'},
          body:JSON.stringify({workspaceId:dev.workspaceId,operationId}),
        });
        assert.equal(response.status,200);
        const {phase,data}=await response.json() as {phase:string;data:unknown};return {phase,data};
      };
      const canonical=await status();assert.equal(canonical.phase,'UNKNOWN');
      await h.openManager();await h.evalPage('document.getElementById("deactivate").click();');
      await awaitFixture(async()=>/^Inactive/.test(await h.evalPage<string>('return document.getElementById("state").textContent;'))?true:undefined,
        'Setup did not acknowledge Pause.',20_000);
      const grants=(await h.adminRequest('GET','/api/v1/admin/grants')).items as {id:string;revision:number}[];
      const grant=grants.find(item=>item.id===dev.grantId);assert.ok(grant);
      assert.equal((await h.adminRequest('POST','/api/v1/admin/grants/'+grant.id+'/revoke',{expectedRevision:grant.revision})).state,'revoked');
      finishSave();
      const late=await awaitFixture(async()=>receipts.find(r=>r.operationId===operationId&&r.phase!=='UNKNOWN'),
        'Original document did not retain a late receipt.',25_000);
      // Wait for a bounded retry delay long enough to stop the writer before
      // taking the old-reader snapshot; startup occurs only once it is due.
      const snapshot=await awaitFixture(async()=>{
        const current=await protectedCompletion(h,dev.workspaceId,connected.epoch,operationId);
        return current.row.version===3&&current.row.projected&&current.row.late&&!current.row.late.acceptance&&
          current.row.dueAt-Date.now()>10_000?current:undefined;
      },'No protected v3 late receipt with a stable retry interval.',50_000);
      assert.ok(snapshot.row.metadataReserve);
      assert.equal(snapshot.row.acceptance?.receiptDigest,primaryAck.receiptDigest);
      assert.deepEqual(snapshot.row.late!.terminal.result,late.result);
      const priorAttempts=receipts.length;
      await h.replacePackages({xpi:old.xpi.path,worker:current.worker.path},async()=>{
        blocked=false;
        await delay(Math.max(0,snapshot.row.dueAt-Date.now()+100));
      });
      assert.equal(await installedDigest(h),old.xpi.digest);
      await h.getDebugDump();await delay(2_000);
      const preserved=await protectedCompletion(h,dev.workspaceId,connected.epoch,operationId);
      assert.equal(preserved.digest,snapshot.digest,'Predecessor must retain the entire unknown local record byte-for-byte');
      assert.equal(receipts.length,priorAttempts,'Predecessor must not execute or submit unsupported local evidence');
      assert.deepEqual(await status(),canonical);
      await h.replacePackages(current.paths);
      assert.equal(await installedDigest(h),current.xpi.digest);
      const ack=await awaitFixture(async()=>acks.find(ack=>ack.operationId===operationId&&ack.phase===late.phase&&ack.observationAccepted===true),
        'Upgraded Firefox did not deliver the exact retained observation.',75_000);
      const settled=await awaitFixture(async()=>{
        const observed=await protectedCompletion(h,dev.workspaceId,connected.epoch,operationId);
        return observed.row.late?.acceptance?observed:undefined;
      },'Upgraded Firefox did not persist the exact late acknowledgement.',20_000);
      assert.equal(ack.terminalAccepted,false);
      assert.equal(settled.row.version,2);assert.equal(settled.row.metadataReserve,undefined);
      assert.deepEqual(settled.row.original,snapshot.row.original);
      assert.deepEqual(settled.row.terminal,snapshot.row.terminal);
      assert.equal(settled.row.terminalDigest,snapshot.row.terminalDigest);
      assert.equal(settled.row.late!.terminalDigest,snapshot.row.late!.terminalDigest);
      assert.equal(settled.row.late!.acceptance!.receiptDigest,ack.receiptDigest);
      assert.deepEqual(settled.row.late!.terminal,snapshot.row.late!.terminal);
      const recovered=await h.adminRequest('GET',`/api/v1/admin/workspaces/${dev.workspaceId}/recovery?operationId=${operationId}&receiptDigest=${encodeURIComponent(ack.receiptDigest!)}`);
      assert.deepEqual(recovered.result,late.result);
      assert.deepEqual(await status(),canonical);assert.deepEqual(writes,[after]);
      for(const row of receipts.filter(r=>r.phase===late.phase))assert.deepEqual(row,late);
      console.log(JSON.stringify({fixture:'retained-v3-completion',oldXpiSha256:old.xpi.digest,
        currentXpiSha256:current.xpi.digest,workerZipSha256:current.worker.digest,preservedRowSha256:preserved.digest}));
    }finally{finishSave();await h.close();}
  });
