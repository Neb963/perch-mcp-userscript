import assert from 'node:assert/strict';
import {test} from 'node:test';
import {BackgroundGatewayClient,installGatewayControl} from '../../apps/extension/src/gateway-control.js';
import {type ExtensionRuntime,type ExtensionSender} from '../../apps/extension/src/state-broker.js';
import {MemoryStore} from '../../apps/extension/src/storage.js';
import type {Pairing} from '../../apps/extension/src/transport.js';

const origin='https://gateway.fixture.test';
const editor:ExtensionSender={id:'fixture-extension',frameId:0,documentId:'fixture-document',origin:'https://perchance.org',
  url:'https://perchance.org/editor',tab:{id:5,url:'https://perchance.org/editor'}};

test('REM-R01 the background retires an unpublished claim against its original paired origin',async t=>{
  for(const scenario of ['lost-document','replacement-pairing','mismatched-receipt','negative-release'] as const)await t.test(scenario,async()=>{
    const store=new MemoryStore(),installation=crypto.randomUUID(),oldCredential='l'.repeat(43);
    const newOrigin='https://replacement.fixture.test';
    await store.set('perch:installation-id',installation);
    await store.set('perch:pairing',{schemaVersion:1,origin,browserInstallationId:installation,
      pairingInstanceId:crypto.randomUUID(),adminCredential:'a'.repeat(43),executionCredential:'x'.repeat(43)} satisfies Pairing);
    let active=true,listener:Parameters<ExtensionRuntime['onMessage']['addListener']>[0]|undefined;
    let claimStarted!:()=>void,returnClaim!:(value:Response)=>void;
    const started=new Promise<void>(resolve=>{claimStarted=resolve;});
    const response=new Promise<Response>(resolve=>{returnClaim=resolve;});
    const runtime:ExtensionRuntime={id:editor.id!,onMessage:{addListener:callback=>{listener=callback;}},async sendMessage(message){
      return await listener?.(message,editor);
    }};
    const releases:unknown[]=[];
    const fetcher:typeof fetch=async(input,init)=>{
      const url=new URL(String(input));
      if(url.pathname==='/live')return Response.json({ok:true,xpiBackgroundGatewayVersion:1});
      if(url.pathname==='/api/v1/tab/claim'){
        assert.equal(url.origin,origin);
        claimStarted();return response;
      }
      if(url.pathname==='/api/v1/admin/recover'){
        assert.equal(url.origin,newOrigin);
        return Response.json({adminCredential:'b'.repeat(43),executionCredential:'y'.repeat(43)});
      }
      assert.equal(url.pathname,'/api/v1/tab/release');
      releases.push({origin:url.origin,body:JSON.parse(String(init?.body)),bearer:new Headers(init?.headers).get('Authorization'),redirect:init?.redirect});
      return Response.json({ok:scenario!=='negative-release'});
    };
    installGatewayControl(runtime,store,async()=>active,()=>{},fetcher);
    const client=new BackgroundGatewayClient(runtime);
    await client.initialize();
    const claim=client.tab('/api/v1/tab/claim',{workspaceId:'workspace',tabInstanceId:'tab'});
    await started;
    if(scenario==='replacement-pairing')await client.recover(newOrigin,'r'.repeat(43));
    else active=false;
    returnClaim(Response.json({workspaceId:scenario==='mismatched-receipt'?'other':'workspace',tabInstanceId:'tab',epoch:7,
      leaseCredential:oldCredential,expiresAt:Date.now()+60_000}));
    await assert.rejects(claim,{code:'STORAGE_EFFECT_UNKNOWN'});
    assert.deepEqual(releases,scenario==='mismatched-receipt'?[]:[{
      origin,body:{workspaceId:'workspace',tabInstanceId:'tab',epoch:7},bearer:'Bearer '+oldCredential,redirect:'error',
    }]);
    active=true;
    await client.initialize();
    assert.equal(client.diagnostics().preservedFailures.some(record=>record.code==='GATEWAY_CLAIM:LEASE_RELEASE_UNCONFIRMED'),
      scenario==='negative-release'||scenario==='mismatched-receipt');
  });
});

test('REM-R40 background Gateway commands preserve paired credentials without revealing them to editor messages',async()=>{
  const store=new MemoryStore(),installation=crypto.randomUUID();
  await store.set('perch:installation-id',installation);
  const prior:Pairing={schemaVersion:1,origin,browserInstallationId:installation,pairingInstanceId:crypto.randomUUID(),
    adminCredential:'a'.repeat(43),executionCredential:'x'.repeat(43)};
  const next={adminCredential:'b'.repeat(43),executionCredential:'y'.repeat(43)};
  await store.set('perch:pairing',prior);
  let sender=editor,active=true,pairingChanges=0;
  let listener:Parameters<ExtensionRuntime['onMessage']['addListener']>[0]|undefined;
  const replies:unknown[]=[];
  const runtime:ExtensionRuntime={id:editor.id!,onMessage:{addListener:callback=>{listener=callback;}},async sendMessage(message){
    const reply=await listener?.(message,sender);replies.push(reply);return reply;
  }};
  const observed:{path:string;authorization:string|null}[]=[];
  let settlePoll:(()=>void)|undefined;
  const pollStarted=new Promise<void>(resolve=>{settlePoll=resolve;});
  let backgroundSupported=true;
  const fetcher:typeof fetch=async(input,init)=>{
    const address=new URL(String(input)),headers=new Headers(init?.headers);
    assert.equal(address.origin,origin);
    assert.equal(init?.redirect,'error');
    assert.equal(headers.get('X-Perch-Firefox-Control'),'1');
    observed.push({path:address.pathname,authorization:headers.get('Authorization')});
    if(address.pathname==='/live')return Response.json(backgroundSupported?{ok:true,xpiBackgroundGatewayVersion:1}:{ok:true});
    if(address.pathname==='/api/v1/admin/recover')return Response.json(next);
    if(address.pathname==='/api/v1/admin/resources/export')return new Response(new Uint8Array([0,5,255]));
    if(address.pathname==='/api/v1/tab/poll'){
      settlePoll?.();
      return new Promise((_resolve,reject)=>init!.signal!.addEventListener('abort',()=>reject(init!.signal!.reason),{once:true}));
    }
    return Response.json({exact:true});
  };
  const verified=async(current:ExtensionSender)=>active&&current.documentId===editor.documentId&&current.tab?.id===editor.tab?.id;
  installGatewayControl(runtime,store,verified,()=>{pairingChanges++;},fetcher);
  const client=new BackgroundGatewayClient(runtime),stale=new BackgroundGatewayClient(runtime);
  await Promise.all([client.initialize(),stale.initialize()]);
  assert.deepEqual(client.configuration(),{origin,paired:true,browserInstallationId:installation,pairingInstanceId:prior.pairingInstanceId});
  assert.equal(await client.installationId(),installation);
  assert.deepEqual(await client.request('GET','/api/v1/admin/state'),{exact:true});
  assert.deepEqual(await client.tab('/api/v1/tab/rebind-proof',{}),{exact:true});
  assert.deepEqual(await client.exportResources(),new Uint8Array([0,5,255]));
  await assert.rejects(client.request('POST','/api/v1/admin/recover',{}),{code:'PATH_DENIED'});
  await assert.rejects(client.request('POST','/api/v1/admin/pair',{}),{code:'PATH_DENIED'});
  const abort=new AbortController();
  const poll=client.tab('/api/v1/tab/poll',{},'l'.repeat(43),{signal:abort.signal});
  await pollStarted;
  abort.abort();
  await assert.rejects(poll,{code:'CANCELLED'});

  const before=observed.length;
  for(const wrong of [{...editor,id:'page-world'}, {...editor,url:'moz-extension://fake/manager.html'},
    {...editor,tab:{...editor.tab,id:9}},{...editor,documentId:'retired-document'}]){
    sender=wrong;
    await assert.rejects(client.request('GET','/api/v1/admin/state'),{code:'SENDER_DENIED'});
  }
  sender=editor;active=false;
  await assert.rejects(client.request('GET','/api/v1/admin/state'),{code:'SENDER_DENIED'});
  active=true;
  assert.equal(observed.length,before);
  await client.recover(origin,'r'.repeat(43));
  await assert.rejects(stale.request('GET','/api/v1/admin/state'),{code:'PAIRING_APPROVAL_REQUIRED'});
  assert.equal(pairingChanges,1);
  const persisted=await store.get<Pairing>('perch:pairing');
  assert.deepEqual(persisted,{...prior,...next,pairingInstanceId:client.configuration().pairingInstanceId});
  assert.notEqual(persisted?.pairingInstanceId,prior.pairingInstanceId);
  assert.deepEqual(observed,[
    {path:'/live',authorization:null},
    {path:'/api/v1/admin/state',authorization:'Bearer '+prior.adminCredential},
    {path:'/api/v1/tab/rebind-proof',authorization:'Bearer '+prior.executionCredential},
    {path:'/api/v1/admin/resources/export',authorization:'Bearer '+prior.adminCredential},
    {path:'/api/v1/tab/poll',authorization:'Bearer '+'l'.repeat(43)},
    {path:'/api/v1/admin/recover',authorization:null},
  ]);
  const publicBytes=JSON.stringify(replies);
  for(const secret of [prior.adminCredential,prior.executionCredential,next.adminCredential,next.executionCredential])
    assert.ok(!publicBytes.includes(secret));

  installGatewayControl(runtime,store,verified,()=>{pairingChanges++;},fetcher);
  const restarted=new BackgroundGatewayClient(runtime);
  await restarted.initialize();
  backgroundSupported=false;
  const beforeUnsupported=observed.length;
  await assert.rejects(restarted.request('GET','/api/v1/admin/state'),{code:'INCOMPATIBLE_VERSION'});
  assert.deepEqual(observed.slice(beforeUnsupported),[{path:'/live',authorization:null}]);
  backgroundSupported=true;
  assert.equal(restarted.configuration().pairingInstanceId,persisted?.pairingInstanceId);
  assert.deepEqual(await restarted.request('GET','/api/v1/admin/state'),{exact:true});
  assert.equal(observed.at(-1)?.authorization,'Bearer '+next.adminCredential);
});

test('REM-R01 interrupted background connectivity can recover the same lease without retrying uncertain effects',async()=>{
  const installation=crypto.randomUUID(),pairingInstanceId=crypto.randomUUID();
  const configuration={origin,paired:true,browserInstallationId:installation,pairingInstanceId};
  let mode:'lost'|'missing'|'invalid'|'denied'|'ok'='ok';
  const sent:Array<{path?:string;lease?:string;body?:unknown}>=[];
  const runtime:ExtensionRuntime={id:editor.id!,onMessage:{addListener:()=>{}},async sendMessage(raw){
    const message=raw as {requestId:string;cancel?:boolean;command:{action:string;path?:string;lease?:string;body?:unknown}};
    if(message.cancel)return {ok:true,requestId:message.requestId};
    if(message.command.action==='initialize')return {ok:true,requestId:message.requestId,configuration};
    sent.push(message.command);
    if(mode==='lost')throw new Error('Background terminated before acknowledgement');
    if(mode==='missing')return undefined;
    if(mode==='invalid')return {ok:true,requestId:crypto.randomUUID(),configuration};
    if(mode==='denied')return {ok:false,requestId:message.requestId,error:{code:'SENDER_DENIED',status:403}};
    return {ok:true,requestId:message.requestId,configuration,value:{operations:[]}};
  }};
  const client=new BackgroundGatewayClient(runtime);
  await client.initialize();
  const lease='l'.repeat(43),body={workspaceId:'workspace',epoch:7,tabInstanceId:'tab'};
  for(const failure of ['lost','missing'] as const){
    mode=failure;
    for(const path of ['/api/v1/tab/poll','/api/v1/tab/heartbeat']){
      const count=sent.length;
      await assert.rejects(client.tab(path,body,lease),{code:'GATEWAY_UNAVAILABLE',connectivityRetryable:true});
      assert.equal(sent.length,count+1);
      assert.equal(sent.at(-1)?.lease,lease);
      assert.deepEqual(sent.at(-1)?.body,body);
    }
    for(const path of ['/api/v1/tab/claim','/api/v1/tab/segment','/api/v1/tab/reply','/api/v1/tab/release']){
      const count=sent.length;
      await assert.rejects(client.tab(path,body,path.endsWith('/claim')?undefined:lease),{code:'STORAGE_EFFECT_UNKNOWN'});
      assert.equal(sent.length,count+1,'An unknown acknowledgement must never replay its effect');
    }
    await assert.rejects(client.tab('/api/v1/tab/poll',body),{code:'STORAGE_EFFECT_UNKNOWN'});
  }
  mode='invalid';
  await assert.rejects(client.tab('/api/v1/tab/poll',body,lease),{code:'STORAGE_EFFECT_UNKNOWN'});
  mode='denied';
  await assert.rejects(client.tab('/api/v1/tab/poll',body,lease),{code:'SENDER_DENIED'});
  mode='ok';
  assert.deepEqual(await client.tab('/api/v1/tab/poll',body,lease),{operations:[]});
  assert.equal(client.configuration().pairingInstanceId,pairingInstanceId);
  assert.equal(sent.at(-1)?.lease,lease);
});
