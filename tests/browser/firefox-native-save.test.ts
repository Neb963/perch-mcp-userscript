import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import test from 'node:test';
import { createBrowserFixture, DEVELOPMENT_PERMISSIONS } from './firefox-harness.js';

const operationKey = () => `k2.${Date.now()}.${randomUUID()}`;
const sha256=(value:string)=>createHash('sha256').update(value).digest('hex');

test('REM-R70 packaged Firefox verifies native Save and retains recoverable evidence after a lost native reply',
  { timeout: 150_000 }, async () => {
    let savedModel='animal\n  otter\n';
    const savedTemplate='<p>hello</p>';
    const writes: string[]=[];
    const h=await createBrowserFixture({packagedWorker:true,nativeSaveFixture:true,servePublicFixture(request){
      if(request.method==='POST'&&request.path==='/api/getGeneratorPageData'&&
          request.body===JSON.stringify({generatorName:'fixture-gen'})&&!request.hasCredentials){
        return {status:200,type:'application/json',body:JSON.stringify({generator:{id:4242,name:'fixture-gen',
          modelText:savedModel,outputTemplate:savedTemplate,srcManifest:{}}})};
      }
      if(request.method==='POST'&&request.path==='/fixture-native/save'){
        savedModel=request.body;
        writes.push(savedModel);
        return {status:200,type:'text/plain',body:'accepted'};
      }
      return {status:400,type:'text/plain',body:'Invalid fixture request.'};
    }});
    try{
      await h.activateInManager();
      await h.openEditor();
      await h.clickLauncherAndPair();
      await h.approvePairingInManager();
      const dev=await h.setupDevelopmentAssignment([...DEVELOPMENT_PERMISSIONS,'SAVE']);
      await h.openEditor();
      const connected=await h.waitForConnected(15_000,dev.workspaceId);
      await h.evalPage(`window.userOwnsThisGenerator = true;
        window.userCanSaveThisGenerator = true;
        window.srcState.deleteFile('lib/mod.js');
        window.app.saveGenerator = async () => {
          window.__saveCalls++;
          const response = await fetch('/fixture-native/save', {
            method: 'POST', body: window.modelTextEditor.getValue(),
          });
          if (!response.ok || window.__lostSaveReply) throw new Error('Fixture Save reply missing');
        };`);

      const call=async (tool:string,args:Record<string,unknown>,key=operationKey())=>{
        let response=await h.mcpCall(dev.connectorId,dev.accessToken,tool,{target:dev.target,operationKey:key,waitMs:5000,...args});
        const id=response.structuredContent.operationId;
        for(let attempt=0;attempt<5&&['ADMITTED','DISPATCHED','RUNNING'].includes(String(response.structuredContent.phase));attempt++){
          assert.ok(typeof id==='string');
          response=await h.mcpCall(dev.connectorId,dev.accessToken,'operation_status',{target:dev.target,operationKey:key,waitMs:5000});
          assert.equal(response.structuredContent.operationId,id);
        }
        assert.ok(typeof id==='string',JSON.stringify(response));
        return {id,key,receipt:response.structuredContent};
      };
      const verifiedRevision=async(tool:string,args:Record<string,unknown>,field:string)=>{
        const {receipt}=await call(tool,args);
        assert.equal(receipt.phase,'SUCCEEDED',JSON.stringify(receipt));
        const outer=receipt.data as Record<string,unknown>;
        const value=((outer.data??outer) as Record<string,unknown>)[field] as {verified?:boolean;value?:string}|undefined;
        assert.equal(value?.verified,true);
        assert.ok(value?.value && /^[a-f0-9]{64}$/.test(value.value));
        return value.value;
      };
      const draft=async(model:string,lostReply=false)=>{
        await h.evalPage(`window.modelTextEditor.setValue(${JSON.stringify(model)});
          window.__lostSaveReply = ${JSON.stringify(lostReply)};`);
        const manifest=([['index.html',savedTemplate],['main.pjs',model]] as const).map(([path,text])=>
          [path,Buffer.byteLength(text),sha256(text)]);
        const expectedSourceRevision=sha256(JSON.stringify([{generatorId:'4242',slug:'fixture-gen',draftId:''},manifest]));
        assert.equal(await verifiedRevision('read',{files:[{path:'main.pjs'}],expectedSourceRevision},'sourceRevision'),expectedSourceRevision);
        return expectedSourceRevision;
      };
      const original=await verifiedRevision('generator_info',{verifySaved:true},'savedRevision');
      const first='first exact Save\n';
      const firstRevision=await draft(first);
      assert.notEqual(firstRevision,original);
      const accepted=await call('save_generator',{intendedSourceRevision:firstRevision,expectedSavedRevision:original});
      assert.equal(accepted.receipt.phase,'SUCCEEDED',JSON.stringify(accepted.receipt));
      assert.equal(await verifiedRevision('generator_info',{verifySaved:true},'savedRevision'),firstRevision);
      assert.deepEqual(writes,[first]);

      const second='second exact Save with acknowledgement lost\n';
      const secondRevision=await draft(second,true);
      const args={intendedSourceRevision:secondRevision,expectedSavedRevision:firstRevision};
      const uncertain=await call('save_generator',args);
      assert.equal(uncertain.receipt.phase,'UNKNOWN',JSON.stringify(uncertain.receipt));
      assert.equal((await call('save_generator',args,uncertain.key)).id,uncertain.id);
      assert.deepEqual(writes,[first,second]);
      assert.equal(await h.evalPage('return window.__saveCalls;'),2);
      const recoveryPath=`/api/v1/admin/workspaces/${dev.workspaceId}/recovery`;
      const recovery=await h.adminRequest('GET',recoveryPath);
      const operations=recovery.blockingOperations as Record<string,unknown>[];
      const retained=operations.find(operation=>operation.operationId===uncertain.id);
      assert.equal(retained?.tool,'save_generator');
      assert.equal(retained?.epoch,connected.epoch);
      assert.equal(retained?.phase,'UNKNOWN');
      assert.equal(retained?.resolvable,true);
      assert.equal(await verifiedRevision('generator_info',{verifySaved:true},'savedRevision'),secondRevision);

      await h.restartBrowser();
      await h.openManager();
      await h.evalPage('document.getElementById("recovery-heading").parentElement.open = true;');
      const click=async(value:string)=>{
        const result=await h.marionette('WebDriver:FindElement',{using:'id',value});
        const element=(result.value??result) as Record<string,string>;
        await h.marionette('WebDriver:ElementClick',{id:element['element-6066-11e4-a52e-4f735466cecf']});
      };
      await click('recovery-inspect');
      const deadline=Date.now()+5000;
      let scopeId='';
      do{
        const scopes=await h.evalPage<{id:string;label:string}[]>(`return [...document.getElementById('recovery-scope').options]
          .map(option=>({id:option.value,label:option.textContent}));`);
        scopeId=scopes.find(scope=>scope.label.startsWith(dev.workspaceId+' / ')&&scope.label.includes(` / E${connected.epoch} / `))?.id??'';
        if(scopeId)break;
        await new Promise(resolve=>setTimeout(resolve,100));
      }while(Date.now()<deadline);
      assert.match(scopeId,/^[a-f0-9]{64}$/);
      await h.evalPage(`const select = document.getElementById('recovery-scope'); select.value = ${JSON.stringify(scopeId)};
        select.dispatchEvent(new Event('change', { bubbles: true }));`);
      await click('recovery-export');
      const archive=JSON.parse(new TextDecoder().decode(await h.readDownload(`perch-historical-${scopeId.slice(0,16)}.json`))) as
        {scope:{id:string};records:{key:string;sha256:string;row:Record<string,unknown>}[]};
      assert.equal(archive.scope.id,scopeId);
      const journal=archive.records.find(record=>record.key.endsWith(':journal:'+uncertain.id));
      assert.ok(journal);
      assert.equal(journal.row.kind,'SAVE');
      assert.equal(journal.row.state,'UNKNOWN');
      assert.equal(journal.row.gatewayOperationId,uncertain.id);
      assert.equal(journal.row.plannedHash,secondRevision);
      assert.equal(journal.sha256,sha256(JSON.stringify(journal.row)));
      assert.ok(archive.records.some(record=>record.key.endsWith(':root:checkpoint:'+journal.row.checkpointId)));
      assert.deepEqual(writes,[first,second]);
    }finally{await h.close();}
  });
