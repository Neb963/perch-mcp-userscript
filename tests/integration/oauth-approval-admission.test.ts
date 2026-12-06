import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createCapacityHarness} from './gateway-capacity-harness.js';

test('REM-R29 exact pending forms survive allocation saturation and completion emits zero CORS',async()=>{
  const base='https://capacity.test',admin='/api/v1/admin';
  const h=await createCapacityHarness(0,{DEVELOPMENT_CONTRACT_V2_ENABLED:'true',DEVELOPMENT_CONTRACT_V2_EXECUTION_ENABLED:'true'},
    {entryPoint:'tests/fixtures/optimization-fault-runtime.ts'});
  try{
    const connector=await h.request(admin+'/connectors',{expectedRevision:(await h.get(admin+'/state')).revision,label:'Approval admission'});
    const registration=await h.mf.dispatchFetch(base+'/register',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({client_name:'Synthetic approval client',redirect_uris:['https://client.test/approval'],token_endpoint_auth_method:'none'})});
    assert.equal(registration.status,201);
    const {client_id}=await registration.json() as {client_id:string};
    const verifier='approval-fixture-'.padEnd(64,'v');
    const challenge=Buffer.from(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(verifier))).toString('base64url');
    const url=(state:string,issuer=base)=>issuer+'/authorize?'+new URLSearchParams({client_id,redirect_uri:'https://client.test/approval',
      response_type:'code',scope:'mcp',resource:String(connector.endpoint),state,code_challenge:challenge,code_challenge_method:'S256'});
    const authorize=(state:string)=>h.mf.dispatchFetch(url(state),{headers:{Origin:'https://chatgpt.com'}});
    const first=await authorize('original');
    assert.equal(first.status,200);
    const original=await first.text(),id=/name="id" value="([^"]+)"/.exec(original)?.[1],handle=/name="handle" value="([^"]+)"/.exec(original)?.[1];
    assert.ok(id&&handle);
    const list=()=>h.get(admin+'/approvals');
    const before=await list();
    await h.internal(h.registry,'/__fixture_restart',{});
    const duplicates=await Promise.all(Array.from({length:16},()=>authorize('original')));
    for(const duplicate of duplicates){assert.equal(duplicate.status,200);assert.equal(await duplicate.text(),original);}
    assert.deepEqual(await list(),before);

    for(let i=1;i<12;i++)assert.equal((await authorize('other-'+i)).status,200);
    const saturated=await list();
    assert.equal((saturated.items as unknown[]).length,12);
    const limited=await authorize('over-budget');
    assert.equal(limited.status,429);
    assert.match(await limited.text(),/QUOTA_EXCEEDED/);
    assert.ok(Number(limited.headers.get('Retry-After'))>0);
    assert.match(limited.headers.get('Access-Control-Expose-Headers')??'',/Retry-After/);
    assert.equal(await (await authorize('original')).text(),original);
    const wrongIssuer=await h.mf.dispatchFetch(url('foreign-host','https://different.test'),{headers:{Host:'capacity.test'},redirect:'manual'});
    assert.equal(wrongIssuer.status,503);
    assert.match(await wrongIssuer.text(),/SETUP_REQUIRED/);
    assert.deepEqual(await list(),saturated);

    const noCors=(response:{headers:{keys():Iterable<string>}})=>
      assert.ok(![...response.headers.keys()].some(name=>name.startsWith('access-control-')));
    const complete=(origin:string,site:string)=>h.mf.dispatchFetch(base+'/authorize/complete',{method:'POST',redirect:'manual',
      headers:{'Content-Type':'application/x-www-form-urlencoded',Origin:origin,'Sec-Fetch-Site':site},body:new URLSearchParams({id,handle})});
    for(const origin of [base,'https://perchance.org','https://chatgpt.com']){
      const preflight=await h.mf.dispatchFetch(base+'/authorize/complete',{method:'OPTIONS',headers:{Origin:origin,
        'Access-Control-Request-Method':'POST'}});
      assert.equal(preflight.status,origin===base?204:403);
      noCors(preflight);
    }
    const foreign=await complete('https://perchance.org','cross-site');
    assert.equal(foreign.status,403);
    noCors(foreign);
    const waiting=await complete(base,'same-origin');
    assert.equal(waiting.status,200);
    noCors(waiting);
    assert.match(await waiting.text(),/Approval pending/);
    const item=(saturated.items as Record<string,unknown>[]).find(row=>row.id===id)!;
    await h.request(admin+'/approvals/'+id+'/decision',{expectedRevision:item.revision,digest:item.digest,decision:'approve'});
    const completed=await complete(base,'same-origin');
    assert.equal(completed.status,302);
    noCors(completed);
    const callback=new URL(completed.headers.get('Location')!);
    assert.equal(callback.origin,'https://client.test');
    assert.equal(callback.searchParams.get('state'),'original');
    const exchange=await h.mf.dispatchFetch(base+'/token',{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},
      body:new URLSearchParams({grant_type:'authorization_code',code:callback.searchParams.get('code')!,
        redirect_uri:'https://client.test/approval',code_verifier:verifier,client_id,resource:String(connector.endpoint)})});
    assert.equal(exchange.status,200);
  }finally{await h.close();}
});
