import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import test from 'node:test';
import { createBrowserFixture, DEVELOPMENT_PERMISSIONS, type BrowserFixture } from './firefox-harness.js';

const opKey = () => `k2.${Date.now()}.${randomUUID()}`;
const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

async function approveFixtureHost(h: BrowserFixture) {
  const elementKey = 'element-6066-11e4-a52e-4f735466cecf';
  const hostElement = await h.marionette('WebDriver:FindElement', { using: 'css selector', value: '[data-perch-mcp-operator]' });
  const host = (hostElement.value ?? hostElement) as Record<string, string>;
  const result = await h.marionette('WebDriver:GetShadowRoot', { id: host[elementKey] });
  const shadow = (result.value ?? result) as Record<string, string>;
  const rootId = shadow['shadow-6066-11e4-a52e-4f735466cecf'];
  assert.ok(rootId);
  const run = async <T>(script: string, args: unknown[] = []) => (await h.marionette('WebDriver:ExecuteScript', {
    script, args: [shadow, ...args],
  })).value as T;
  const wait = async (script:string,args:unknown[],message:string) => {
    const deadline=performance.now()+10_000;
    while(!await run<boolean>(script,args)){
      assert.ok(performance.now()<deadline,message);
      await new Promise(resolve=>setTimeout(resolve,100));
    }
  };
  const click = async (label: string) => {
    const deadline=Date.now()+5000;
    while(Date.now()<deadline){
      const ref=await run<Record<string,string>|null>(`return Array.from(arguments[0].querySelectorAll('button'))
        .find(button => button.textContent.trim() === arguments[1] && !button.disabled && button.getClientRects().length) ?? null;`, [label]);
      if(ref?.[elementKey]){
        try{await h.marionette('WebDriver:ElementClick',{id:ref[elementKey]});return;}
        catch(error){if(!(error instanceof Error)||!error.message.includes('"error":"stale element reference"'))throw error;}
      }
      await new Promise(resolve=>setTimeout(resolve,100));
    }
    assert.fail(`Console button ${label} did not become available.`);
  };
  await click('Perch MCP');
  // Opening the console starts a refresh that can replace the whole panel.
  // Complete that refresh before loading settings into a particular panel.
  await wait(`return [...arguments[0].querySelectorAll('button')].some(button =>
    button.textContent.trim() === 'Refresh' && !button.disabled && button.getClientRects().length);`,
    [],'The initial operator refresh must settle before opening Settings.');
  await click('Settings');
  await click('Load approved fetch hosts');
  const selector='textarea[aria-label="Exact approved public hostnames"]';
  await wait('return arguments[0].querySelector(arguments[1])?.disabled === false;',
    [selector],'The operator must read the current host policy.');
  await run('arguments[0].querySelector(arguments[1]).value = "perchance.org";', [selector]);
  await click('Save approved fetch hosts');
  await wait(`return arguments[0].querySelector('[role="status"]')?.textContent === 'Completed.' &&
    [...arguments[0].querySelectorAll('button')].some(button => button.textContent.trim() ===
    'Load approved fetch hosts' && !button.disabled);`,[],'The operator must receive the host policy write acknowledgement.');
  // Remove the draft from the UI so the readback has to come from storage.
  await run('arguments[0].querySelector(arguments[1]).value = "";', [selector]);
  await click('Load approved fetch hosts');
  await wait('return arguments[0].querySelector(arguments[1])?.value === "perchance.org";',
    [selector],'The stored policy must contain exactly the approved fixture host.');
  await click('Close');
}

test('REM-R70 packaged Firefox performs approved public GET, POST and read-only import with independent payload readback',
  { timeout: 150_000 }, async t => {
    const requests: { method: string; path: string; body: string; hasCredentials: boolean }[] = [];
    const getBytes='governed public GET\n🦦';
    const postBody='approved fixture request';
    const postBytes='provider accepted fixture request';
    const source='public fixture source = 42\n';
    let changeImportOnReadback=false;
    let changedRead=0;
    let holdGet: {arrived:()=>void;release:Promise<void>}|undefined;
    const h=await createBrowserFixture({ packagedWorker:true, async servePublicFixture(request){
      requests.push(request);
      if(request.method==='GET'&&request.path==='/fixture-public/get'){
        if(holdGet){holdGet.arrived();await holdGet.release;}
        return { status:200, type:'text/plain; charset=utf-8', body:getBytes };
      }
      if(request.method==='POST'&&request.path==='/fixture-public/post'&&request.body===postBody)
        return { status:201, type:'text/plain; charset=utf-8', body:postBytes };
      if(request.method==='POST'&&request.path==='/api/getGeneratorPageData'&&
         request.body===JSON.stringify({generatorName:'public-fixture'}))return {status:200,type:'application/json',
        body:JSON.stringify({generator:{id:'public-fixture-id',name:'public-fixture',
          modelText:changeImportOnReadback&&++changedRead>1?'changed after first metadata read':source,
          outputTemplate:'<p>public fixture</p>',srcManifest:{}}})};
      return { status:404,type:'text/plain',body:'Unknown fixture request.' };
    }});
    try{
      await h.activateInManager();
      await h.openEditor();
      await h.clickLauncherAndPair();
      await h.approvePairingInManager();
      const dev=await h.setupDevelopmentAssignment([...DEVELOPMENT_PERMISSIONS,'FETCH_PUBLIC','FETCH_POST']);
      await h.openEditor();
      await h.waitForConnected(15_000,dev.workspaceId);
      assert.match(await h.evalPage<string>('document.cookie = "fixture_cookie=present; Secure; SameSite=Lax"; return document.cookie;'),/fixture_cookie=present/);
      await approveFixtureHost(h);

      const receive=async (tool:string,args:Record<string,unknown>,operationKey=opKey())=>{
        let response=await h.mcpCall(dev.connectorId,dev.accessToken,tool,{target:dev.target,operationKey,waitMs:5000,...args});
        const operationId=response.structuredContent.operationId;
        for(let attempt=0;attempt<5&&['ADMITTED','DISPATCHED','RUNNING'].includes(String(response.structuredContent.phase));attempt++){
          assert.ok(typeof operationId==='string');
          response=await h.mcpCall(dev.connectorId,dev.accessToken,'operation_status',{target:dev.target,operationKey,waitMs:5000});
          assert.equal(response.structuredContent.operationId,operationId);
        }
        assert.ok(typeof operationId==='string');
        return {operationId,response};
      };
      const call=async (tool:string,args:Record<string,unknown>,operationKey=opKey())=>{
        const {operationId,response}=await receive(tool,args,operationKey);
        assert.equal(response.isError,false,JSON.stringify(response));
        assert.equal(response.structuredContent.phase,'SUCCEEDED',JSON.stringify(response));
        const outer=response.structuredContent.data as Record<string,unknown>;
        return {operationId,data:(outer.data??outer) as Record<string,unknown>};
      };
      const verifyRead=async(path:string,contents:string)=>{
        const {data}=await call('read',{files:[{path,encoding:'utf8'}]});
        const files=data.files as {path:string;content:string;sha256:string}[];
        assert.equal(files.length,1);
        assert.equal(files[0]?.path,path);
        assert.equal(files[0]?.content,contents);
        assert.equal(files[0]?.sha256,sha256(contents));
      };
      const errorCode=(row:Record<string,unknown>)=>(row.error as {code?:string}|undefined)?.code??
        (row.data as {error?:{code?:string}}|undefined)?.error?.code;
      const getPath='src/governed-browser.txt';
      const get=await call('fetch_url',{requests:[{url:'https://perchance.org/fixture-public/get',path:getPath,ifAbsent:true}]});
      assert.deepEqual((get.data.receipts as Record<string,unknown>[]).map(({path,status,sha256})=>({path,status,sha256})),
        [{path:getPath,status:200,sha256:sha256(getBytes)}]);
      assert.equal(await h.evalPage(`return new TextDecoder().decode(window.srcState.readFile('governed-browser.txt'));`),getBytes);
      await verifyRead(getPath,getBytes);

      const postPath='scratch/approved-post.txt';
      const postKey=opKey();
      const postArgs={requests:[{method:'POST',url:'https://perchance.org/fixture-public/post',path:postPath,body:postBody,ifAbsent:true}]};
      const post=await call('fetch_url',postArgs,postKey);
      assert.deepEqual((post.data.receipts as Record<string,unknown>[]).map(({path,status,sha256})=>({path,status,sha256})),
        [{path:postPath,status:201,sha256:sha256(postBytes)}]);
      assert.equal((await call('fetch_url',postArgs,postKey)).operationId,post.operationId);
      await verifyRead(postPath,postBytes);

      await call('fetch_generator',{generators:[{slug:'public-fixture'}]});
      await verifyRead('imports/public-fixture/main.pjs',source);
      assert.deepEqual(requests,[
        {method:'GET',path:'/fixture-public/get',body:'',hasCredentials:false},
        {method:'POST',path:'/fixture-public/post',body:postBody,hasCredentials:false},
        ...Array.from({length:4},()=>({method:'POST',path:'/api/getGeneratorPageData',
          body:JSON.stringify({generatorName:'public-fixture'}),hasCredentials:false})),
      ]);
      const denied=await receive('fetch_url',{requests:[{url:'https://cdn.perchance.org/fixture-public/get',
        path:'scratch/unapproved.txt',ifAbsent:true}]});
      assert.equal(denied.response.structuredContent.phase,'REJECTED');
      assert.equal(denied.response.structuredContent.effectState,'NONE');
      assert.equal(errorCode(denied.response.structuredContent),'SCOPE_DENIED');
      assert.equal(requests.length,6);

      changeImportOnReadback=true;
      const changed=await receive('fetch_generator',{generators:[{slug:'public-fixture'}]});
      assert.equal(changed.response.structuredContent.phase,'REJECTED');
      assert.equal(changed.response.structuredContent.effectState,'NONE');
      assert.equal(errorCode(changed.response.structuredContent),'STALE_REVISION');
      assert.equal(changedRead,2);
      await verifyRead('imports/public-fixture/main.pjs',source);

      await t.test('REM-R70 revocation during a real fixture GET fences its native file publication', async()=>{
        let arrive!:()=>void, release!:()=>void;
        const reached=new Promise<void>(resolve=>{arrive=resolve;});
        const responseReady=new Promise<void>(resolve=>{release=resolve;});
        holdGet={arrived:arrive,release:responseReady};
        const workspaceNamespace=await h.mf.getDurableObjectNamespace('WORKSPACES');
        const workspace=workspaceNamespace.get(workspaceNamespace.idFromName(dev.workspaceId));
        const key=opKey();
        const input={target:dev.target,operationKey:key,waitMs:0,timeoutMs:30_000,
          requests:[{url:'https://perchance.org/fixture-public/get',path:'src/revoked-browser.txt',ifAbsent:true}]};
        const admitted=await h.mcpCall(dev.connectorId,dev.accessToken,'fetch_url',input);
        const operationId=admitted.structuredContent.operationId;
        assert.ok(typeof operationId==='string');
        const admittedAt=admitted.structuredContent.serverTimeMs;
        assert.ok(typeof admittedAt==='number'&&Number.isSafeInteger(admittedAt));
        const authoritative=async()=>{
          const response=await workspace.fetch('https://internal/internal/status',{
            method:'POST',headers:{'content-type':'application/json'},
            body:JSON.stringify({workspaceId:dev.workspaceId,operationId}),
          });
          assert.equal(response.status,200);
          const row=await response.json() as {operationId:string;phase:string};
          assert.equal(row.operationId,operationId);
          return row;
        };
        let alarm: ReturnType<typeof setTimeout>|undefined;
        try{
          await Promise.race([reached,new Promise<never>((_,reject)=>{
            alarm=setTimeout(()=>reject(new Error('The original GET did not reach the isolated server.')),12_000);
          })]);
          assert.equal((await authoritative()).phase,'RUNNING');
          assert.equal(await h.evalPage('return Boolean(window.srcState.readFile("revoked-browser.txt"));'),false);
          const grants=(await h.adminRequest('GET','/api/v1/admin/grants')).items as Record<string,unknown>[];
          const grant=grants.find(row=>row.id===dev.grantId);
          assert.ok(grant);
          const revoked=await h.adminRequest('POST',`/api/v1/admin/grants/${dev.grantId}/revoke`,{expectedRevision:grant.revision});
          assert.equal(revoked.state,'revoked');
        }finally{clearTimeout(alarm);release();}
        const deadline=admittedAt+input.timeoutMs+5000;
        let row=await authoritative();
        while(['ADMITTED','DISPATCHED','RUNNING'].includes(row.phase)&&Date.now()<deadline){
          await new Promise(resolve=>setTimeout(resolve,100));
          row=await authoritative();
        }
        assert.ok(['REJECTED','CANCELLED','UNKNOWN'].includes(row.phase),JSON.stringify(row));
        const duplicate=await h.mf.dispatchFetch(`${h.gatewayOrigin}/mcp/${dev.connectorId}`,{
          method:'POST',headers:{Authorization:`Bearer ${dev.accessToken}`,'Content-Type':'application/json',
            Accept:'application/json, text/event-stream','MCP-Protocol-Version':'2025-11-25'},
          body:JSON.stringify({jsonrpc:'2.0',id:randomUUID(),method:'tools/call',params:{name:'fetch_url',arguments:input}}),
        });
        if(duplicate.status===200){
          const denied=await duplicate.json() as {result:{isError:boolean;structuredContent:Record<string,unknown>}};
          assert.equal(denied.result.isError,true);
          assert.equal(errorCode(denied.result.structuredContent),'REVOKED');
          assert.equal(denied.result.structuredContent.operationId,null);
        }else assert.equal(duplicate.status,401);
        assert.equal(await h.evalPage('return Boolean(window.srcState.readFile("revoked-browser.txt"));'),false);
        assert.equal(requests.filter(request=>request.path==='/fixture-public/get').length,2);
      });
    }finally{await h.close();}
  });
