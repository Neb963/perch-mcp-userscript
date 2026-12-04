import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {createBrowserFixture,DEVELOPMENT_PERMISSIONS} from './firefox-harness.js';

const waitUntil=async(check:()=>boolean|Promise<boolean>,message:string,timeoutMs=25_000)=>{
  const expires=performance.now()+timeoutMs;
  while(!await check()){
    assert.ok(performance.now()<expires,message);
    await delay(100);
  }
};

async function retryCompletionAfterRestart(late:boolean) {
  let blocked=true;
  const submitted:unknown[]=[];
  const acknowledgements:unknown[]=[];
  const h=await createBrowserFixture({packagedWorker:true,failCompletion(receipt){submitted.push(receipt);return blocked;},
    dropCompletionAcknowledgement(acknowledgement){
      if(!late)return false;
      acknowledgements.push(acknowledgement);
      return acknowledgements.length===1;
    }});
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
      target:assignment.target,operationKey,waitMs:0,timeoutMs:late?20_000:60_000,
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
      return await response.json() as {operationId:string;phase:string;data?:unknown;
        lateEvidence?:{observations:{digest:string;phase:string;source:string}[]}};
    };
    assert.equal((await status()).phase,'RUNNING');
    let canonical:Awaited<ReturnType<typeof status>>|undefined;
    if(late){
      await waitUntil(async()=>{
        const observed=await status();
        if(observed.phase!=='UNKNOWN')return false;
        canonical=observed;
        return true;
      },'The Worker did not settle the original exposed mutation at its deadline');
      assert.equal(canonical?.lateEvidence,undefined);
      assert.equal((canonical?.data as {status?:string})?.status,'UNKNOWN');
    }
    await h.openManager();
    await h.evalPage('document.getElementById("deactivate").click();');
    await waitUntil(async()=>/^Inactive/.test(await h.evalPage<string>('return document.getElementById("state").textContent;')),
      'Firefox did not acknowledge owner Pause');
    const grants=(await h.adminRequest('GET','/api/v1/admin/grants')).items as Array<Record<string,unknown>>;
    const grant=grants.find(item=>item.id===assignment.grantId);
    assert.ok(grant);
    assert.equal((await h.adminRequest('POST','/api/v1/admin/grants/'+grant.id+'/revoke',{expectedRevision:grant.revision})).state,'revoked');
    if(late){
      const click=async(value:string)=>{
        const found=await h.marionette('WebDriver:FindElement',{using:'id',value});
        const element=(found.value??found) as Record<string,string>;
        await h.marionette('WebDriver:ElementClick',{id:element['element-6066-11e4-a52e-4f735466cecf']});
      };
      await h.evalPage('document.getElementById("recovery-heading").parentElement.open = true;');
      await click('recovery-inspect');
      let scopeId='';
      await waitUntil(async()=>{
        const options=await h.evalPage<{id:string;label:string}[]>(`return [...document.getElementById('recovery-scope').options]
          .map(option=>({id:option.value,label:option.textContent}));`);
        scopeId=options.find(option=>option.label.startsWith(assignment.workspaceId+' / ')&&
          option.label.includes(` / E${connected.epoch} / `))?.id??'';
        return /^[a-f0-9]{64}$/.test(scopeId);
      },'Firefox Setup did not find the original completion scope after Pause and revocation');
      await h.evalPage(`const select=document.getElementById('recovery-scope'); select.value=${JSON.stringify(scopeId)};
        select.dispatchEvent(new Event('change',{bubbles:true}));`);
      await click('recovery-export');
      const bytes=await h.readDownload(`perch-historical-${scopeId.slice(0,16)}.json`);
      const text=new TextDecoder().decode(bytes);
      const archive=JSON.parse(text) as {scope:{id:string};records:{key:string;sha256:string;
        row:{original:Record<string,unknown>;terminal:{result:unknown};acceptance?:unknown}}[]};
      assert.equal(archive.scope.id,scopeId);
      const retained=archive.records.find(record=>record.key.endsWith(':compat:completion:'+operationId));
      assert.ok(retained);
      assert.equal(retained.row.original.documentDigest,original.documentDigest);
      assert.equal(retained.row.original.intentDigest,original.intentDigest);
      assert.deepEqual(retained.row.terminal.result,original.result);
      assert.equal(retained.row.acceptance,undefined);
      assert.equal(retained.sha256,createHash('sha256').update(JSON.stringify(retained.row)).digest('hex'));
      const report=await h.evalPage<string>('return document.getElementById("recovery-error").textContent;');
      assert.equal(report.match(/SHA-256: ([a-f0-9]{64})$/)?.[1],createHash('sha256').update(bytes).digest('hex'));
      assert.doesNotMatch(text,/perch:extension:completion-signing-v1|leaseCredential|executionCredential/);
    }
    let beforeRestart=0;
    await h.restartBrowser(()=>{beforeRestart=submitted.length;blocked=false;});
    await waitUntil(async()=>{
      if(submitted.length<=beforeRestart)return false;
      const observed=await status();
      return late?acknowledgements.length>=2&&observed.lateEvidence?.observations.length===1:observed.phase==='SUCCEEDED';
    },'The restarted background did not settle the original completion',late?70_000:25_000);
    const settled=await status();
    assert.equal(settled.operationId,operationId);
    if(late){
      assert.equal(settled.phase,'UNKNOWN');
      assert.deepEqual(settled.data,canonical?.data);
      const [entry]=settled.lateEvidence!.observations;
      assert.match(entry!.digest,/^v2:[a-f0-9]{64}$/);
      assert.equal(entry!.phase,'SUCCEEDED');
      assert.equal(entry!.source,'COMPLETION');
      const [lost,retry]=acknowledgements;
      assert.deepEqual(retry,lost);
      assert.equal((retry as {observationAccepted:boolean}).observationAccepted,true);
      assert.equal((retry as {terminalAccepted:boolean}).terminalAccepted,false);
      assert.equal((retry as {receiptDigest:string}).receiptDigest,entry!.digest);
      const recovery=await h.adminRequest('GET','/api/v1/admin/workspaces/'+assignment.workspaceId+
        '/recovery?operationId='+operationId+'&receiptDigest='+encodeURIComponent(entry!.digest));
      assert.equal(recovery.operationId,operationId);
      assert.deepEqual(recovery.result,original.result);
    }else assert.equal(settled.phase,'SUCCEEDED');
    for(const receipt of submitted)assert.deepEqual(receipt,original);
  }finally{await h.close();}
}

test('REM-R14 packaged Firefox retries the original completion after owner Pause, Grant revocation and restart',
  {timeout:110_000},()=>retryCompletionAfterRestart(false));

test('REM-R15 packaged Firefox delivers verified completion after the Worker retains a deadline UNKNOWN',
  {timeout:155_000},()=>retryCompletionAfterRestart(true));

test('REM-R01 packaged Firefox releases a committed claim after the original document navigates away',
  {timeout:130_000},async()=>{
    let armed=false,seen:{workspaceId:string;epoch:number;tabInstanceId:string}|undefined;
    let activeEpoch:number|undefined;
    const portReleases:{workspaceId:string;epoch:number;tabInstanceId:string}[]=[];
    let allowReply!:()=>void;
    const gate=new Promise<void>(resolve=>{allowReply=resolve;});
    const h=await createBrowserFixture({packagedWorker:true,afterCommittedClaim(claim){
      if(!armed||seen)return;
      seen=claim;
      return gate;
    },failLeaseRelease(release){
      if(release.epoch!==activeEpoch)return false;
      if(release.gatewayControl)return true;
      const {workspaceId,epoch,tabInstanceId}=release;
      portReleases.push({workspaceId,epoch,tabInstanceId});
      return false;
    }});
    try{
      await h.activateInManager();
      await h.openEditor();
      await h.clickLauncherAndPair();
      await h.approvePairingInManager();
      const assignment=await h.setupDevelopmentAssignment();
      armed=true;
      await h.openEditor();
      const committedUntil=performance.now()+12_000;
      while(!seen&&performance.now()<committedUntil)await delay(100);
      assert.ok(seen,'The Worker never committed the paused claim response');
      assert.equal(seen.workspaceId,assignment.workspaceId);
      const original=seen;
      const currentLease=async()=>(await h.adminRequest('GET',`/api/v1/admin/workspaces/${assignment.workspaceId}/recovery`)).activeLease;
      assert.equal((await currentLease() as {epoch:number})?.epoch,original.epoch);
      await h.marionette('WebDriver:Navigate',{url:'about:blank'});
      assert.equal((await h.marionette('WebDriver:GetCurrentURL')).value,'about:blank');
      allowReply();
      const releaseUntil=performance.now()+10_000;
      while(await currentLease()!==null&&performance.now()<releaseUntil)await delay(100);
      assert.equal(await currentLease(),null,'The background did not release the undelivered original lease');
      await h.openEditor();
      const active=await h.waitForConnected(15_000,assignment.workspaceId,original.epoch+1);
      assert.ok(active.epoch>original.epoch);
      activeEpoch=active.epoch;
      await h.marionette('WebDriver:Navigate',{url:'about:blank'});
      await waitUntil(async()=>portReleases.length>0&&await currentLease()===null,
        'The registered Firefox Port did not retire the exact lease when the editor release was blocked');
      assert.equal(portReleases[0]?.workspaceId,assignment.workspaceId);
      assert.equal(portReleases[0]?.epoch,activeEpoch);
      assert.notEqual(portReleases[0]?.tabInstanceId,original.tabInstanceId);
      await h.openEditor();
      const replacement=await h.waitForConnected(15_000,assignment.workspaceId,active.epoch+1);
      assert.ok(replacement.epoch>active.epoch);
      assert.equal((await currentLease() as {epoch:number})?.epoch,replacement.epoch);
    }finally{
      allowReply();
      await h.close();
    }
  });

for(const revokeWhileSaving of [false,true])test(revokeWhileSaving
  ?'REM-R14 packaged Firefox appends a new original-document Save receipt after Pause and Grant revocation'
  :'REM-R15 packaged Firefox retains a recovered primary and a later original-document Save receipt',
  {timeout:195_000},async()=>{
    const identity={generatorId:'4242',slug:'fixture-gen',draftId:''};
    const before='animal\n  otter\n',after='later verified saved source\n',html='<p>hello</p>';
    const sha256=(value:string)=>createHash('sha256').update(value).digest('hex');
    const revision=(model:string)=>sha256(JSON.stringify([identity,[['index.html',Buffer.byteLength(html),sha256(html)],
      ['main.pjs',Buffer.byteLength(model),sha256(model)]]]));
    type Completion={operationId:string;phase:string;documentDigest:string;intentDigest:string;
      workspaceId:string;epoch:number;tabInstanceId:string;result:{status:string;effectState:string;error?:{message:string}}};
    type Ack={operationId:string;phase:string;receiptDigest:string;terminalAccepted:boolean;observationAccepted?:boolean};
    const submitted:Completion[]=[],acks:Ack[]=[],writes:string[]=[];
    let finishSave!:()=>void,saved=before,publicReadbacks=0;
    let lostLateAcknowledgement=false,replayAfterRestart=false,postRestartLateRequests=0;
    const nativeReply=new Promise<void>(resolve=>{finishSave=resolve;});
    const h=await createBrowserFixture({packagedWorker:true,nativeSaveFixture:true,
      async servePublicFixture(request){
        if(request.method==='POST'&&request.path==='/fixture-native/save'){
          writes.push(request.body);
          saved=request.body;
          await nativeReply;
          return {status:200,type:'text/plain',body:'accepted'};
        }
        if(request.method==='POST'&&request.path==='/api/getGeneratorPageData'&&
          request.body===JSON.stringify({generatorName:identity.slug})&&!request.hasCredentials){
          if(saved===after)publicReadbacks++;
          return {status:200,type:'application/json',body:JSON.stringify({generator:{id:4242,name:identity.slug,
            modelText:saved,outputTemplate:html,srcManifest:{}}})};
        }
        return {status:400,type:'text/plain',body:'Unexpected fixture request.'};
      },
      failCompletion(raw){
        const receipt=raw as Completion;
        submitted.push(receipt);
        if(receipt.phase==='UNKNOWN')return false;
        if(replayAfterRestart)postRestartLateRequests++;
        return lostLateAcknowledgement&&!replayAfterRestart;
      },
      dropCompletionAcknowledgement(raw){
        const ack=raw as Ack;
        acks.push(ack);
        if(ack.phase==='UNKNOWN'||lostLateAcknowledgement)return false;
        lostLateAcknowledgement=true;
        return true;
      },
    });
    try{
      await h.activateInManager();
      await h.openEditor();
      await h.clickLauncherAndPair();
      await h.approvePairingInManager();
      const dev=await h.setupDevelopmentAssignment([...DEVELOPMENT_PERMISSIONS,'SAVE']);
      await h.openEditor();
      const connected=await h.waitForConnected(15_000,dev.workspaceId);
      await h.evalPage(`window.userOwnsThisGenerator=true;
        window.userCanSaveThisGenerator=true;
        window.srcState.deleteFile('lib/mod.js');
        window.modelTextEditor.setValue(${JSON.stringify(after)});
        window.app.saveGenerator=async()=>{
          const response=await fetch('/fixture-native/save',{method:'POST',body:window.modelTextEditor.getValue()});
          if(!response.ok)throw new Error('Synthetic native Save was not accepted');
        };`);
      const admission=await h.mcpCall(dev.connectorId,dev.accessToken,'save_generator',{
        target:dev.target,operationKey:`k2.${Date.now()}.${randomUUID()}`,waitMs:0,timeoutMs:20_000,
        intendedSourceRevision:revision(after),expectedSavedRevision:revision(before),
      });
      const operationId=admission.structuredContent.operationId;
      assert.equal(typeof operationId,'string',JSON.stringify(admission));
      await waitUntil(()=>writes.length===1,'The original Firefox document did not invoke the synthetic Save');
      await waitUntil(()=>acks.some(ack=>ack.operationId===operationId&&ack.phase==='UNKNOWN'),
        'The Firefox background did not deliver the recovered receipt while Save awaited its response',70_000);
      const [primary]=submitted;
      assert.ok(primary);
      assert.equal(primary.operationId,operationId);
      assert.equal(primary.epoch,connected.epoch);
      assert.equal(primary.phase,'UNKNOWN');
      assert.equal(primary.result.error?.message,'The original execution ended without a retained terminal reply.');
      assert.equal(publicReadbacks,0);
      const workspaces=await h.mf.getDurableObjectNamespace('WORKSPACES');
      const workspace=workspaces.get(workspaces.idFromName(dev.workspaceId));
      const canonical=async()=>{
        const response=await workspace.fetch('https://internal/internal/status',{
          method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({workspaceId:dev.workspaceId,operationId}),
        });
        assert.equal(response.status,200);
        const {phase,data}=await response.json() as {phase:string;data:unknown};
        return {phase,data};
      };
      const original=await canonical();
      assert.equal(original.phase,'UNKNOWN');
      if(revokeWhileSaving){
        // The Setup tab does not navigate away from the editor that still
        // owns the invoked Save and its pending native response.
        await h.openManager();
        await h.evalPage('document.getElementById("deactivate").click();');
        await waitUntil(async()=>/^Inactive/.test(await h.evalPage<string>(
          'return document.getElementById("state").textContent;')),
        'Firefox did not acknowledge Pause while the original Save was waiting');
        const grants=(await h.adminRequest('GET','/api/v1/admin/grants')).items as Array<Record<string,unknown>>;
        const grant=grants.find(item=>item.id===dev.grantId);
        assert.ok(grant);
        const revoked=await h.adminRequest('POST','/api/v1/admin/grants/'+grant.id+'/revoke',
          {expectedRevision:grant.revision});
        assert.equal(revoked.state,'revoked');
        assert.equal(publicReadbacks,0);
        assert.equal(submitted.some(receipt=>receipt.phase!=='UNKNOWN'),false);
      }
      finishSave();
      await waitUntil(()=>acks.some(ack=>ack.operationId===operationId&&ack.phase!=='UNKNOWN'),
        'The original Firefox document did not submit the independently verified late receipt');
      assert.ok(publicReadbacks>0);
      const late=submitted.find(receipt=>receipt.phase!=='UNKNOWN');
      assert.ok(late);
      assert.ok(['SUCCEEDED','PARTIAL'].includes(late.phase));
      assert.equal(late.result.effectState,late.phase==='SUCCEEDED'?'VERIFIED':'PARTIAL');
      for(const field of ['workspaceId','epoch','tabInstanceId','operationId','intentDigest','documentDigest'] as const)
        assert.equal(late[field],primary[field],field);
      assert.equal(acks.filter(ack=>ack.phase===late.phase).length,1);
      await h.restartBrowser(()=>{replayAfterRestart=true;});
      await waitUntil(()=>postRestartLateRequests>0&&acks.filter(ack=>ack.phase===late.phase).length>=2,
        'Firefox did not retry the late receipt after losing the first committed acknowledgement',70_000);
      assert.deepEqual(writes,[after]);
      assert.deepEqual(await canonical(),original);
      const originalAck=acks.find(ack=>ack.phase===primary.phase)!;
      const lateAcks=acks.filter(ack=>ack.phase===late.phase);
      assert.notEqual(originalAck.receiptDigest,lateAcks[0]?.receiptDigest);
      assert.equal(lateAcks[0]?.terminalAccepted,false);
      assert.equal(lateAcks[0]?.observationAccepted,true);
      assert.deepEqual(lateAcks[1],lateAcks[0]);
      for(const receipt of submitted.filter(receipt=>receipt.phase===late.phase))assert.deepEqual(receipt,late);
      const retained=await h.adminRequest('GET',`/api/v1/admin/workspaces/${dev.workspaceId}/recovery?operationId=${operationId}`+
        `&receiptDigest=${encodeURIComponent(lateAcks[0]!.receiptDigest)}`);
      assert.deepEqual(retained.result,late.result);
    }finally{
      finishSave();
      await h.close();
    }
  });
