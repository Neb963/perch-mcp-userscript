import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {createBrowserFixture,DEVELOPMENT_PERMISSIONS,type BrowserFixture} from './firefox-harness.js';

const waitUntil=async(check:()=>boolean|Promise<boolean>,message:string,timeoutMs=25_000)=>{
  const expires=performance.now()+timeoutMs;
  while(!await check()){
    assert.ok(performance.now()<expires,message);
    await delay(100);
  }
};

type CompletionArchiveRow={
  original:Record<string,unknown>;
  terminal:{result:unknown};
  acceptance?:unknown;
  late?:{terminal:{result:unknown};acceptance?:unknown};
};

async function exportOriginalCompletion(h:BrowserFixture,workspaceId:string,epoch:number,operationId:string){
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
    scopeId=options.find(option=>option.label.startsWith(workspaceId+' / ')&&
      option.label.includes(` / E${epoch} / `))?.id??'';
    return /^[a-f0-9]{64}$/.test(scopeId);
  },'Firefox Setup did not find the original completion scope after Pause and revocation');
  await h.evalPage(`const select=document.getElementById('recovery-scope'); select.value=${JSON.stringify(scopeId)};
    select.dispatchEvent(new Event('change',{bubbles:true}));`);
  await click('recovery-export');
  const bytes=await h.readDownload(`perch-historical-${scopeId.slice(0,16)}.json`);
  const text=new TextDecoder().decode(bytes);
  const archive=JSON.parse(text) as {scope:{id:string};records:{key:string;sha256:string;row:CompletionArchiveRow}[]};
  assert.equal(archive.scope.id,scopeId);
  const retained=archive.records.find(record=>record.key.endsWith(':compat:completion:'+operationId));
  assert.ok(retained);
  assert.equal(retained.sha256,createHash('sha256').update(JSON.stringify(retained.row)).digest('hex'));
  const report=await h.evalPage<string>('return document.getElementById("recovery-error").textContent;');
  assert.equal(report.match(/SHA-256: ([a-f0-9]{64})$/)?.[1],createHash('sha256').update(bytes).digest('hex'));
  assert.doesNotMatch(text,/perch:extension:completion-signing-v1|leaseCredential|executionCredential/);
  return retained.row;
}

// Independent JSON receipt oracle: sort by the unsigned UTF-8 bytes of
// each key, not the implementation's digest helper.
function fixtureReceiptDigest(value:unknown):string{
  const encode=(input:unknown):string=>{
    if(Array.isArray(input))return '['+input.map(encode).join(',')+']';
    if(input!==null&&typeof input==='object')return '{'+Object.entries(input)
      .sort(([a],[b])=>Buffer.compare(Buffer.from(a),Buffer.from(b)))
      .map(([key,item])=>JSON.stringify(key)+':'+encode(item)).join(',')+'}';
    const result=JSON.stringify(input);
    assert.equal(typeof result,'string');
    return result;
  };
  return 'v2:'+createHash('sha256').update(encode(value)).digest('hex');
}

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
      const retained=await exportOriginalCompletion(h,assignment.workspaceId,connected.epoch,operationId);
      assert.equal(retained.original.documentDigest,original.documentDigest);
      assert.equal(retained.original.intentDigest,original.intentDigest);
      assert.deepEqual(retained.terminal.result,original.result);
      assert.equal(retained.acceptance,undefined);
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


test('REM-R01 packaged Firefox rebinds the same document after real background termination and retires only its exact Port lease',
  {timeout:140_000},async()=>{
    type Claim={workspaceId:string;epoch:number;tabInstanceId:string};
    const claims:Claim[]=[],releases:(Claim&{gatewayControl:boolean})[]=[];
    const receipts:Record<string,unknown>[]=[];
    let blockRelease=false,portOnly=false;
    const h=await createBrowserFixture({packagedWorker:true,
      afterCommittedClaim(claim){claims.push(claim);},
      failLeaseRelease(release){
        releases.push(release);
        return blockRelease||(portOnly&&release.gatewayControl);
      },
      failCompletion(receipt){receipts.push(receipt as Record<string,unknown>);return false;}
    });
    try{
      await h.activateInManager();
      await h.openEditor();
      await h.clickLauncherAndPair();
      await h.approvePairingInManager();
      const assignment=await h.setupDevelopmentAssignment();
      await h.openEditor();
      const connected=await h.waitForConnected(15_000,assignment.workspaceId);
      const lease=claims.find(claim=>claim.workspaceId===assignment.workspaceId&&claim.epoch===connected.epoch);
      assert.ok(lease,'Missing committed original claim');
      const claimCount=claims.length;
      const active=async()=>(await h.adminRequest('GET',
        '/api/v1/admin/workspaces/'+assignment.workspaceId+'/recovery')).activeLease as {epoch:number;tabInstanceId:string}|null;
      assert.equal((await active())?.epoch,lease.epoch);
      const marker=randomUUID();
      await h.evalPage('window.__perchBackgroundRestartWitness='+JSON.stringify(marker));
      // Terminate only Firefox's nonpersistent background. Preserve the actual
      // editor document and its controller, and make any unload release
      // response a synthetic transport failure without committing it.
      blockRelease=true;
      await h.setContext('chrome');
      try{
        const termination=await h.evalPage<{before:string;after:string}>(`
          const extension=WebExtensionPolicy.getByID("perch-mcp@neb963.local").extension;
          const before=extension.backgroundState;
          return extension.terminateBackground({ignoreDevToolsAttached:true,disableResetIdleForTest:true})
            .then(()=>({before,after:extension.backgroundState}));`);
        assert.equal(termination.before,'running');
        assert.equal(termination.after,'stopped','The actual background must terminate');
      }finally{await h.setContext('content');}
      assert.equal(await h.evalPage('return window.__perchBackgroundRestartWitness'),marker);
      assert.equal((await active())?.epoch,lease.epoch);
      // A new scoped operation must wake and bind the actual background to
      // the original lease. A new claim or refreshed document is not a pass.
      const admission=await h.mcpCall(assignment.connectorId,assignment.accessToken,'batch',{
        target:assignment.target,operationKey:`k2.${Date.now()}.${randomUUID()}`,waitMs:0,timeoutMs:60_000,
        actions:[{id:'one-write',tool:'write',args:{files:[
          {path:'scratch/background-restart.txt',encoding:'utf8',content:'original-document-rebind',ifAbsent:true},
        ]}}],
      });
      const operationId=admission.structuredContent.operationId;
      assert.ok(typeof operationId==='string'&&operationId.length>0,JSON.stringify(admission));
      const workspaces=await h.mf.getDurableObjectNamespace('WORKSPACES');
      const workspace=workspaces.get(workspaces.idFromName(assignment.workspaceId));
      let status:{phase?:string;data?:unknown}|undefined;
      const terminal=new Set(['SUCCEEDED','REJECTED','CANCELLED','UNKNOWN','PARTIAL']);
      await waitUntil(async()=>{
        const response=await workspace.fetch('https://internal/internal/status',{
          method:'POST',headers:{'Content-Type':'application/json'},
          body:JSON.stringify({workspaceId:assignment.workspaceId,operationId}),
        });
        assert.equal(response.status,200);
        status=await response.json() as typeof status;
        return terminal.has(status?.phase??'');
      },'The original editor did not complete its operation after background restart',60_000);
      assert.equal(status?.phase,'SUCCEEDED',JSON.stringify({status,claims,releases,active:await active()}));
      const receipt=receipts.find(item=>item.operationId===operationId);
      assert.ok(receipt,'Missing actual completion from the rebound background');
      assert.equal(receipt.epoch,lease.epoch);
      assert.equal(receipt.tabInstanceId,lease.tabInstanceId);
      assert.equal(receipt.phase,'SUCCEEDED');
      assert.equal((receipt.result as {effectState:string}).effectState,'VERIFIED');
      assert.equal(claims.length,claimCount,'Background recovery must not claim a new lease');
      assert.equal(await h.evalPage('return window.__perchBackgroundRestartWitness'),marker);
      assert.equal((await active())?.epoch,lease.epoch);
      // Block the ordinary content teardown; the newly registered real Port
      // must independently release exactly this original lease.
      const releaseCount=releases.length;
      portOnly=true;blockRelease=false;
      await h.marionette('WebDriver:Navigate',{url:'about:blank'});
      await waitUntil(async()=>releases.slice(releaseCount).some(r=>
        !r.gatewayControl&&r.workspaceId===lease.workspaceId&&r.epoch===lease.epoch&&r.tabInstanceId===lease.tabInstanceId)
        &&await active()===null,'The rebound Port did not retire the exact original lease');
      const beforeReplacement=releases.length;
      await h.openEditor();
      const replacement=await h.waitForConnected(15_000,assignment.workspaceId,lease.epoch+1);
      const successor=claims.find(claim=>claim.workspaceId===assignment.workspaceId&&claim.epoch===replacement.epoch);
      assert.ok(successor);
      assert.notEqual(successor.tabInstanceId,lease.tabInstanceId);
      assert.equal((await active())?.epoch,successor.epoch);
      await delay(500);
      assert.equal((await active())?.epoch,successor.epoch);
      assert.equal(releases.slice(beforeReplacement).some(r=>r.epoch===successor.epoch),false);
    }finally{await h.close();}
  });

for(const scenario of ['normal','revoked','capacity'] as const)test(scenario==='capacity'
  ?'REM-R15 packaged Firefox retains the capacity-rejected original Save observation after revocation and restart'
  :scenario==='revoked'
    ?'REM-R14 packaged Firefox appends a new original-document Save receipt after Pause and Grant revocation'
    :'REM-R15 packaged Firefox retains a recovered primary and a later original-document Save receipt',
  {timeout:scenario==='capacity'?240_000:195_000},async()=>{
    const revokeWhileSaving=scenario!=='normal',capacityMode=scenario==='capacity';
    const identity={generatorId:'4242',slug:'fixture-gen',draftId:''};
    const before='animal\n  otter\n',after='later verified saved source\n',html='<p>hello</p>';
    const sha256=(value:string)=>createHash('sha256').update(value).digest('hex');
    const revision=(model:string)=>sha256(JSON.stringify([identity,[['index.html',Buffer.byteLength(html),sha256(html)],
      ['main.pjs',Buffer.byteLength(model),sha256(model)]]]));
    type Completion={operationId:string;phase:string;documentDigest:string;intentDigest:string;
      workspaceId:string;epoch:number;tabInstanceId:string;result:{status:string;effectState:string;error?:{message:string}}};
    type Ack={operationId:string;phase:string;receiptDigest:string;terminalAccepted:boolean;observationAccepted?:boolean};
    const submitted:Completion[]=[],acks:Ack[]=[],writes:string[]=[];
    const refusals:{receipt:Completion;status:number;code:unknown}[]=[];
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
        return !capacityMode&&lostLateAcknowledgement&&!replayAfterRestart;
      },
      exhaustCompletionCapacity(raw){
        if(!capacityMode||(raw as Completion).phase==='UNKNOWN')return undefined;
        const initial=submitted.find(receipt=>receipt.phase==='UNKNOWN');
        assert.ok(initial);
        const ack=acks.find(item=>item.operationId===initial.operationId&&item.phase==='UNKNOWN');
        assert.ok(ack);
        return ack.observationAccepted===true?Buffer.byteLength(JSON.stringify(initial.result)):0;
      },
      observeCompletionResponse(raw,status,response){
        const receipt=raw as Completion;
        if(capacityMode&&receipt.phase!=='UNKNOWN'&&status===429)
          refusals.push({receipt,status,code:(response as {code?:unknown}).code});
      },
      dropCompletionAcknowledgement(raw){
        const ack=raw as Ack;
        acks.push(ack);
        if(capacityMode||ack.phase==='UNKNOWN'||lostLateAcknowledgement)return false;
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
      assert.ok(typeof operationId==='string'&&operationId.length>0,JSON.stringify(admission));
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
      const status=async()=>{
        const response=await workspace.fetch('https://internal/internal/status',{
          method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({workspaceId:dev.workspaceId,operationId}),
        });
        assert.equal(response.status,200);
        return await response.json() as {phase:string;data:unknown;
          lateEvidence?:{observations:{digest:string;scopeDigest:string;source:string}[];rejected?:{digest:string;scopeDigest:string;source:string}}};
      };
      const canonical=async()=>{const {phase,data}=await status();return {phase,data};};
      const initialStatus=await status();
      const original={phase:initialStatus.phase,data:initialStatus.data};
      assert.equal(original.phase,'UNKNOWN');
      const primaryAck=acks.find(ack=>ack.operationId===operationId&&ack.phase===primary.phase);
      assert.ok(primaryAck);
      const initialBodies=primaryAck.observationAccepted===true?[primary.result]:[];
      const occupied=initialBodies.reduce((sum,body)=>sum+Buffer.byteLength(JSON.stringify(body)),0);
      if(capacityMode){
        assert.equal(primaryAck.terminalAccepted,initialBodies.length===0);
        assert.equal(initialStatus.lateEvidence?.rejected,undefined);
        const observations=initialStatus.lateEvidence?.observations??[];
        assert.deepEqual(observations.map(row=>row.digest),initialBodies.map(fixtureReceiptDigest));
      }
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
      await waitUntil(()=>capacityMode?refusals.length>0:acks.some(ack=>ack.operationId===operationId&&ack.phase!=='UNKNOWN'),
        capacityMode?'The packaged Worker did not reject the original late receipt at its actual evidence capacity':
          'The original Firefox document did not submit the independently verified late receipt',capacityMode?60_000:25_000);
      assert.ok(publicReadbacks>0);
      const late=submitted.find(receipt=>receipt.phase!=='UNKNOWN');
      assert.ok(late);
      assert.ok(['SUCCEEDED','PARTIAL'].includes(late.phase));
      assert.equal(late.result.effectState,late.phase==='SUCCEEDED'?'VERIFIED':'PARTIAL');
      for(const field of ['workspaceId','epoch','tabInstanceId','operationId','intentDigest','documentDigest'] as const)
        assert.equal(late[field],primary[field],field);
      if(capacityMode){
        const receiptDigest=fixtureReceiptDigest(late.result);
        const retained=await status();
        assert.equal(retained.phase,'UNKNOWN');
        assert.deepEqual(retained.data,original.data);
        assert.equal(retained.lateEvidence?.observations.length,initialBodies.length+2);
        assert.equal(retained.lateEvidence?.rejected?.digest,receiptDigest);
        assert.equal(retained.lateEvidence?.rejected?.source,'COMPLETION');
        const prior=retained.lateEvidence!.observations;
        assert.equal(new Set([...prior.map(row=>row.scopeDigest),retained.lateEvidence!.rejected!.scopeDigest]).size,1);
        const expectedBodies:unknown[]=[...initialBodies];
        for(const [character,budget] of [['x',256*1024],['y',256*1024-occupied]] as const){
          const body={operationId,status:'SUCCEEDED',effectState:'VERIFIED',data:''};
          body.data=character.repeat(budget-Buffer.byteLength(JSON.stringify(body)));
          expectedBodies.push(body);
        }
        let acceptedBytes=0;
        for(const [index,row] of prior.entries()){
          const body=expectedBodies[index];
          assert.equal(row.digest,fixtureReceiptDigest(body));
          assert.equal(row.source,'COMPLETION');
          const recovered=await h.adminRequest('GET',`/api/v1/admin/workspaces/${dev.workspaceId}/recovery?operationId=${operationId}&receiptDigest=${encodeURIComponent(row.digest)}`);
          assert.deepEqual(recovered.result,body);
          acceptedBytes+=Buffer.byteLength(JSON.stringify(recovered.result));
        }
        assert.equal(acceptedBytes,512*1024);
        for(const refusal of refusals){
          assert.equal(refusal.status,429);
          assert.equal(refusal.code,'EVIDENCE_CAPACITY');
          assert.deepEqual(refusal.receipt,late);
        }
        assert.equal(acks.some(ack=>ack.operationId===operationId&&ack.phase!=='UNKNOWN'),false);
        let beforeRestart=0;
        await h.restartBrowser(()=>{beforeRestart=refusals.length;replayAfterRestart=true;});
        await waitUntil(()=>postRestartLateRequests>0&&refusals.length>beforeRestart,
          'The restarted Firefox background did not retain and retry the capacity-rejected receipt',70_000);
        assert.deepEqual(writes,[after]);
        assert.deepEqual(await canonical(),original);
        assert.deepEqual((await status()).lateEvidence,retained.lateEvidence);
        for(const refusal of refusals){
          assert.equal(refusal.code,'EVIDENCE_CAPACITY');
          assert.deepEqual(refusal.receipt,late);
        }
        assert.equal(acks.some(ack=>ack.operationId===operationId&&ack.phase!=='UNKNOWN'),false);
        await h.openManager();
        const archived=await exportOriginalCompletion(h,dev.workspaceId,connected.epoch,operationId);
        assert.equal(archived.original.documentDigest,primary.documentDigest);
        assert.equal(archived.original.intentDigest,primary.intentDigest);
        assert.deepEqual(archived.terminal.result,primary.result);
        assert.deepEqual(archived.late?.terminal.result,late.result);
        assert.equal(archived.late?.acceptance,undefined);
        const recoveryPath=`/api/v1/admin/workspaces/${dev.workspaceId}/recovery?operationId=${operationId}&receiptDigest=${encodeURIComponent(receiptDigest)}`;
        // The rejected marker is not a fabricated accepted body at the Worker.
        await assert.rejects(h.adminRequest('GET',recoveryPath),/\(404\).*NOT_FOUND/);
        return;
      }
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
