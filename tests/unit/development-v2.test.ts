import assert from 'node:assert/strict';
import test from 'node:test';
import { z } from 'zod/v4';
import { CfWorkerJsonSchemaValidator } from '@modelcontextprotocol/server/validators/cf-worker';
import { discoveryInputSchema } from '../../apps/gateway/src/tool-catalog-compat.js';
import { browserToolSchemas, developmentToolDefinitions, parseDevelopmentCall, requiredPermissionsV2 } from '../../packages/contracts/src/development-v2.js';
import { ToolError } from '../../packages/contracts/src/errors.js';
import {expandImportPublication} from '../../packages/contracts/src/import-publication.js';
import type {ResultPublication} from '../../packages/contracts/src/operations-v2.js';
import { workspaceStatusV2Schema } from '../../packages/contracts/src/target.js';
import { executeDevelopment, type DevelopmentContext } from '../../apps/extension/src/development-v2.js';
import { executeCompute, ExecutionError } from '../../apps/extension/src/compute.js';
import { BrowserError, digest,type KeyValueStore } from '../../apps/extension/src/native-types.js';
import { VirtualFileSystem } from '../../apps/extension/src/vfs.js';
import type { NativeAdapter } from '../../apps/extension/src/adapter.js';
import { MemoryStore } from '../../apps/extension/src/storage.js';
import { retainSegmentPermit } from '../../apps/extension/src/segment-invocation.js';

async function fixture(tool: string, args: Record<string,unknown>) {
  const store = new MemoryStore();
  const vfs = await VirtualFileSystem.openBound({} as NativeAdapter,store,{
    workspaceId:'workspace',installationId:'installation',assignmentGeneration:1,bindingGeneration:1,
    epoch:1,generatorId:'generator',draftId:'',
  },{assertCurrent:()=>undefined});
  const revision = (await vfs.localView()).revision.value;
  await vfs.writeLocalBatch([{path:'scratch/input',bytes:new Uint8Array([65])}],revision);
  const permits: string[] = [];
  const context: DevelopmentContext = {
    envelope:{version:2,target:'w2.workspace.1.1',workspaceId:'workspace',bindingRevision:1,
      assignmentGeneration:1,bindingGeneration:1,connectorId:'connector',grantId:'grant',epoch:1,
      tabInstanceId:'tab',operationId:'operation',operationKey:'k2.'+Date.now()+'.'+crypto.randomUUID(),
      policyRevision:1,permissionRevision:1,deadlineMs:Date.now()+30000,tool,args,
      permissions:['READ_SOURCE','WRITE_SOURCE','COMPUTE','FETCH_PUBLIC'],traceId:'trace'},
    vfs, signal:new AbortController().signal, assertCurrent:async()=>undefined,
    permit:async kind=>{permits.push(kind);}, recordStep:async()=>undefined,
    additional:async()=>{throw new BrowserError('UNSUPPORTED_INTERFACE','No external fixture available.');},
  };
  return {context,permits,vfs,store};
}

test('REM-R14 a stale restricted publication reply preserves possible effects and never reuses its volatile token',async()=>{
  const f=await fixture('fetch_url',{requests:[{url:'https://example.com/item',path:'scratch/received',ifAbsent:true}]});
  f.context.envelope.permissions=['FETCH_PUBLIC','WRITE_SOURCE'];
  await f.store.set('perch:fetch-approved-hosts',['example.com']);
  const original=crypto.randomUUID();
  const actions:string[]=[];
  (f.store as KeyValueStore).writePrivate=async(_key,raw)=>{
    const request=raw as {action:string;token?:string};
    actions.push(request.action);
    if(request.action==='preflight')return {token:original};
    assert.equal(request.token,original);
    if(request.action==='begin')return {staged:true};
    if(request.action==='chunk')return {offset:1};
    assert.equal(request.action,'publish');
    throw new BrowserError('STALE_REVISION','Synthetic loss of the original restricted publication session.');
  };
  let fetches=0;
  await assert.rejects(executeDevelopment(f.context,undefined,async()=>{
    fetches++;
    return new Response('x');
  }),(error:unknown)=>error instanceof ExecutionError&&error.code==='STALE_REVISION'&&error.effectState==='UNKNOWN');
  assert.equal(fetches,1);
  assert.deepEqual(actions,['preflight','begin','chunk','publish']);
  assert.deepEqual(f.permits,['public-get','source-publication']);
});

test('catalog contains 19 names and rejects nested management, Save, POST and missing mutation keys', () => {
  assert.equal(developmentToolDefinitions.length,19);
  const target='w2.workspace.1.1', operationKey='k2.'+Date.now()+'.'+crypto.randomUUID();
  assert.throws(()=>parseDevelopmentCall('write',{target,files:[{path:'scratch/new',encoding:'utf8',content:'safe',ifAbsent:true}]}),/operationKey/);
  for(const tool of ['save_generator','batch','operation_status','skill','workspace_status']) {
    assert.throws(()=>parseDevelopmentCall('batch',{target,operationKey,actions:[{tool,args:{}}]}),/Invalid development/);
  }
  assert.throws(()=>parseDevelopmentCall('batch',{target,operationKey,actions:[{tool:'fetch_url',
    args:{requests:[{method:'POST',url:'https://fixture.test/',path:'scratch/out',body:'x',ifAbsent:true}]}}]}),/Invalid development/);
});

test('REM-R27 standalone, batch and browser validation agree on policy-independent input errors',async()=>{
  const target='w2.workspace.1.1',operationKey='k2.'+Date.now()+'.'+crypto.randomUUID();
  const publicUrl='https://fixture.example.org/file';
  const request=(path:string,url=publicUrl)=>({url,path,ifAbsent:true as const});
  const vectors=[
    {tool:'read',args:{files:[{path:'main.pjs'},{path:'main.pjs'}]},code:'PATH_DENIED'},
    {tool:'fetch_url',args:{requests:[request('scratch/item','relative/path')]},code:'INVALID_INPUT'},
    {tool:'fetch_url',args:{requests:[request('scratch/item','https://fixture.example.org/file#fragment')]},code:'PATH_DENIED'},
    {tool:'fetch_url',args:{requests:[request('scratch/Dir'),request('scratch/dir')]},code:'PATH_DENIED'},
    {tool:'fetch_url',args:{requests:[request('scratch/dir'),request('scratch/dir/file')]},code:'PATH_DENIED'},
    {tool:'fetch_generator',args:{generators:[{slug:'fixture'},{slug:'fixture'}]},code:'INVALID_INPUT'},
    {tool:'fetch_generator',args:{generators:[{slug:'fixture',paths:['src/a','src/a/b']}]},code:'PATH_DENIED'},
    {tool:'fetch_generator',args:{generators:[{slug:'fixture',paths:['scratch/private']}]},code:'PATH_DENIED'},
    {tool:'capture_page_image',args:{format:'png',quality:0.8},code:'INVALID_INPUT'},
    {tool:'capture_page_image',args:{quality:0.8},code:'INVALID_INPUT'},
  ];
  for(const {tool,args,code} of vectors){
    const batch={actions:[{tool,args}]};
    for(const input of [{tool,args},{tool:'batch',args:batch}]){
      assert.throws(()=>parseDevelopmentCall(input.tool,{target,operationKey,...input.args}),{code});
      const {context,permits}=await fixture(input.tool,input.args);
      await assert.rejects(executeDevelopment(context,undefined,async()=>{throw new Error('Invalid request reached fetch');}),{code});
      assert.deepEqual(permits,[]);
    }
  }
  const post=(body:string)=>({requests:[{method:'POST',...request('scratch/body'),body}]});
  assert.equal(parseDevelopmentCall('fetch_url',{target,operationKey,...post('é'.repeat(131_072))}).name,'fetch_url');
  assert.throws(()=>parseDevelopmentCall('fetch_url',{target,operationKey,...post('é'.repeat(131_073))}),{code:'LIMIT_EXCEEDED'});
  assert.throws(()=>parseDevelopmentCall('fetch_url',{target,operationKey,...post('x'.repeat(262_145))}),{code:'INVALID_INPUT'});
  const input={requests:[request('scratch/data')]};
  assert.equal(parseDevelopmentCall('fetch_url',{target,operationKey,...input}).name,'fetch_url');
  const {context,permits}=await fixture('fetch_url',input);
  await assert.rejects(executeDevelopment(context,undefined,async()=>{throw new Error('Unapproved host reached fetch');}),{code:'SCOPE_DENIED'});
  assert.deepEqual(permits,[]);
});

test('REM-R27 advertised capture and discovery branches agree with runtime validation',()=>{
  const target='w2.workspace.1.1';
  const validator=new CfWorkerJsonSchemaValidator();
  const check=(tool:string,args:Record<string,unknown>,valid:boolean)=>{
    const wire=developmentToolDefinitions.find(entry=>entry.name===tool)!;
    const schema=discoveryInputSchema(wire.inputSchema);
    assert.equal(schema.type,'object');
    assert.equal(schema.anyOf,undefined);
    assert.equal(validator.getValidator(schema)(args).valid,valid,JSON.stringify(args));
    if(valid)assert.equal(parseDevelopmentCall(tool,args).name,tool);
    else assert.throws(()=>parseDevelopmentCall(tool,args),{code:'INVALID_INPUT'});
  };
  for(const args of [{},{limit:1,cursor:'opaque-cursor'},{target,detail:false,verifySource:true}]){
    check('workspace_status',args,true);
    assert.equal(workspaceStatusV2Schema.safeParse(args).success,true);
  }
  for(const args of [{cursor:''},{target,limit:10},{target,cursor:'opaque-cursor'},{detail:false},{verifySource:true}]){
    check('workspace_status',args,false);
    assert.equal(workspaceStatusV2Schema.safeParse(args).success,false);
  }
  for(const args of [{target},{target,format:'png'},{target,format:'jpeg',quality:0.1},{target,format:'webp',quality:1}])
    check('capture_page_image',args,true);
  for(const args of [{target,quality:0.8},{target,format:'png',quality:0.8},{target,format:'webp',quality:1.1},{target,maxWidth:2049}])
    check('capture_page_image',args,false);
});


test('S03-015/021/022/023 wire input enforces closed batch and exact delivery fields',()=>{
  const target='w2.workspace.1.1', operationKey='k2.'+Date.now()+'.'+crypto.randomUUID();
  const read=()=>({files:[{path:'main.pjs'}]});
  const write=()=>({files:[{path:'scratch/new.txt',encoding:'utf8',content:'value',ifAbsent:true}]});
  const reject=(fn:()=>unknown)=>
    assert.throws(fn,(error:unknown)=>error instanceof ToolError && error.code==='INVALID_INPUT');
  // A pure read accepts an omitted or explicitly supplied canonical key.
  assert.equal(parseDevelopmentCall('read',{target,...read()}).name,'read');
  assert.equal(parseDevelopmentCall('read',{target,operationKey,...read()}).delivery?.operationKey,operationKey);
  // Mutations and effect-capable preview operations must retain one intent key.
  reject(()=>parseDevelopmentCall('write',{target,...write()}));
  reject(()=>parseDevelopmentCall('page_refresh',{target}));
  reject(()=>parseDevelopmentCall('save_generator',{target,
    intendedSourceRevision:'a'.repeat(64),expectedSavedRevision:'b'.repeat(64)}));
  reject(()=>parseDevelopmentCall('batch',{target,
    actions:[{tool:'write',args:write()}]}));
  const accepted=parseDevelopmentCall('batch',{target,operationKey,
    actions:[{tool:'read',args:read()},{tool:'write',args:write()}]});
  assert.equal((accepted.args.actions as unknown[]).length,2);
  // The nested grammar is closed: no Save, management, operation recovery,
  // recursive batch or network POST, irrespective of argument validity.
  for(const tool of ['save_generator','operation_status','cancel_operation','batch','workspace_status','create_generator']) {
    reject(()=>parseDevelopmentCall('batch',{target,operationKey,
      actions:[{tool,args:{}}]}));
  }
  reject(()=>parseDevelopmentCall('batch',{target,operationKey,
    actions:[{tool:'fetch_url',args:{requests:[{method:'POST',url:'https://example.test/data',
      path:'scratch/resp',body:'x',ifAbsent:true}]}}]}));
  // Nested target/operationKey/waitMs may not override the one outer scope.
  for(const extra of [{target},{operationKey},{waitMs:1}]) {
    reject(()=>parseDevelopmentCall('batch',{target,operationKey,actions:[
      {tool:'read',args:{...read(),...extra}},
    ]}));
  }
});

test('S03-002/003/004/005/006: malformed standalone requests fail before admission; valid Unicode and bytes pass', () => {
  const target = 'w2.workspace.1.1', operationKey = 'k2.' + Date.now() + '.' + crypto.randomUUID();
  const write = (content: string, encoding: 'utf8' | 'base64' = 'utf8', path = 'scratch/new') =>
    parseDevelopmentCall('write', {target, operationKey,
      files: [{path, encoding, content, ifAbsent: true}]});
  const invalid = (fn: () => unknown, code: string = 'INVALID_INPUT') =>
    assert.throws(fn, (error: unknown) => error instanceof ToolError && error.code === code);
  invalid(() => parseDevelopmentCall('read', {target, files: [{path: 'main.pjs'}], unrelated: 1}));
  invalid(() => parseDevelopmentCall('set_viewport_size', {
    target, operationKey, reset: true, width: 400, height: 300}));
  invalid(() => parseDevelopmentCall('capture_page_image', {target, format: 'gif'}));
  invalid(() => parseDevelopmentCall('read', {target, files: [{path: 'main.pjs', encoding: 'latin1'}]}));
  for (const text of ['\uD800', '\uDC00', 'valid\uD800invalid']) {
    invalid(() => write(text));
    invalid(() => parseDevelopmentCall('execute_js', {target, js: text, access: {}}));
    invalid(() => parseDevelopmentCall('batch', {target, operationKey,
      actions: [{tool: 'write', args: {files: [{path: 'scratch/new', encoding: 'utf8', content: text, ifAbsent: true}]}}]}));
  }
  const emoji = 'source 😀 stable';
  assert.equal((write(emoji).args.files as {content: string}[])[0]?.content, emoji);
  assert.equal((write('', 'base64').args.files as {content: string}[])[0]?.content, '');
  assert.equal((write('8J+YgA==', 'base64').args.files as {content: string}[])[0]?.content, '8J+YgA==');
  for (const bad of ['!', 'AAA', 'AB==', 'A===', 'A=AA', 'AA A']) invalid(() => write(bad, 'base64'));
  invalid(() => write('/w==', 'base64', 'index.html'));
  const transferId = '550e8400-e29b-41d4-a716-446655440000';
  for (const bad of ['!!AA', 'AAA', 'AB==']) invalid(() =>
    parseDevelopmentCall('write', {target, operationKey, mode: 'chunk', transferId, offset: 0, data: bad}));
  assert.equal((parseDevelopmentCall('write', {target, operationKey, mode: 'chunk', transferId,
    offset: 0, data: 'AAAA'}).args.data), 'AAAA');
  invalid(() => parseDevelopmentCall('write', {target, operationKey, files: [
    {path: 'scratch/A', encoding: 'utf8', content: 'a', ifAbsent: true},
    {path: 'scratch/a', encoding: 'utf8', content: 'b', ifAbsent: true},
  ]}), 'PATH_DENIED');
  invalid(() => parseDevelopmentCall('delete', {target, operationKey,
    paths: [{path: 'scratch/existing'}]}));
  invalid(() => parseDevelopmentCall('rename', {target, operationKey,
    moves: [{from: 'scratch/existing', to: 'src/moved', destination: 'absent', ifSha256: 'a'.repeat(64)}]}), 'PATH_DENIED');
});


test('S03-007/008 admission rejects excessive nesting and UTF-8 serialized bytes before durable effects', () => {
  const target = 'w2.workspace.1.1', operationKey='k2.'+Date.now()+'.'+crypto.randomUUID();
  const write=(content:string)=>parseDevelopmentCall('write',{target,operationKey,
    files:[{path:'scratch/budget.txt',encoding:'utf8',content,ifAbsent:true}]});
  const rejected=(fn:()=>unknown)=>
    assert.throws(fn,(error:unknown)=>error instanceof ToolError && error.code==='LIMIT_EXCEEDED');
  let tooDeep:unknown='leaf';
  for(let i=0;i<18;i++) tooDeep={nested:tooDeep};
  rejected(()=>parseDevelopmentCall('read',{target,files:[{path:'main.pjs'}],unrelated:tooDeep}));
  rejected(()=>parseDevelopmentCall('workspace_status',{target,unrelated:tooDeep}));
  const tooMany=Array.from({length:16_385},()=>0);
  rejected(()=>parseDevelopmentCall('read',{target,files:[{path:'main.pjs'}],unrelated:tooMany}));
  // Schema permits 512 KiB for an individual input field, but the wire
  // reserves bytes for the authenticated envelope and result metadata.
  rejected(()=>write('x'.repeat(512*1024)));
  assert.equal(write('x'.repeat(200_000)).name,'write');
  assert.equal(parseDevelopmentCall('read',{target,files:[{path:'main.pjs'}]}).name,'read');
});

test('S03-009 browser revalidates admitted standalone mutations before any effect',async()=>{
  const file={path:'scratch/revalidated.txt',encoding:'utf8' as const,content:'safe',ifAbsent:true as const};
  const f=await fixture('write',{files:[file]});
  const before=(await f.vfs.localView()).files.map(row=>row.path);
  const denied=async(args:Record<string,unknown>,code?:string)=>{
    f.context.envelope.args=args;
    await assert.rejects(executeDevelopment(f.context),
      (error:unknown)=>error instanceof BrowserError&&(!code||error.code===code));
    assert.deepEqual((await f.vfs.localView()).files.map(row=>row.path),before);
    assert.deepEqual(f.permits,[],'Invalid admitted work must not acquire a publication permit');
  };
  await denied({files:[file,{...file,content:'duplicate'}]},'PATH_DENIED');
  await denied({files:[{...file,content:'AA A',encoding:'base64'}]});
  await denied({files:[file],target:'w2.other.1.1'},'INVALID_INPUT');
  await denied({files:[file],operationKey:'k2.malformed'},'INVALID_INPUT');
  await denied({files:[file],unrecognized:true},'INVALID_INPUT');
  f.context.envelope.args={files:[file]};
  f.context.envelope.permissions=['READ_SOURCE'];
  await assert.rejects(executeDevelopment(f.context),
    (error:unknown)=>error instanceof BrowserError&&error.code==='SCOPE_DENIED');
  assert.deepEqual(f.permits,[]);
  f.context.envelope.permissions=['READ_SOURCE','WRITE_SOURCE'];
  const result=await executeDevelopment(f.context);
  assert.ok(result);
  assert.deepEqual(f.permits,['source-publication']);
  assert.equal(new TextDecoder().decode(await (await f.vfs.localView()).read(file.path)),'safe');
});


test('S03-020 bounds delivery wait independently of every applicable tool execution timeout',()=>{
  const target='w2.workspace.1.1';
  const operationKey='k2.'+Date.now()+'.'+crypto.randomUUID();
  const hash='a'.repeat(64);
  const read={files:[{path:'scratch/input'}]};
  const inputs:Record<string,Record<string,unknown>>={
    read, write:{files:[{path:'scratch/new',encoding:'utf8',content:'x',ifAbsent:true}]},
    delete:{paths:[{path:'scratch/input',ifSha256:hash}]},
    rename:{moves:[{from:'scratch/input',to:'scratch/moved',ifSha256:hash,destination:'absent'}]},
    list_files:{},page_eval:{js:'return 1',timeoutMs:20_000},page_refresh:{timeoutMs:20_000},
    preview_diagnostics:{},set_viewport_size:{reset:true,timeoutMs:20_000},
    capture_page_image:{},execute_js:{js:'return 1',timeoutMs:30_000,access:{}},
    fetch_url:{requests:[{url:'https://fixture.example.org/file',path:'scratch/fetched',ifAbsent:true}]},
    fetch_generator:{generators:[{slug:'demo'}]},
    generator_info:{},save_generator:{intendedSourceRevision:hash,expectedSavedRevision:hash,timeoutMs:30_000},
    batch:{actions:[{tool:'read',args:read}],timeoutMs:30_000},
  };
  for(const [tool,args] of Object.entries(inputs)){
    const call=(waitMs:unknown)=>parseDevelopmentCall(tool,{target,operationKey,waitMs,...args});
    const noWait=parseDevelopmentCall(tool,{target,operationKey,...args});
    const early=call(0),bounded=call(10_000);
    assert.equal(early.delivery?.waitMs,0,tool);
    assert.equal(bounded.delivery?.waitMs,10_000,tool);
    assert.deepEqual(early.args,noWait.args,tool+' wait should not mutate execution input');
    assert.deepEqual(bounded.args,noWait.args,tool+' wait should not extend execution timeout');
    assert.ok(!Object.hasOwn(bounded.args,'waitMs'),tool+' wait leaked into operation args');
    for(const invalid of [-1,10_001,0.5,'10000']) {
      assert.throws(()=>call(invalid),
        (error:unknown)=>error instanceof ToolError&&error.code==='INVALID_INPUT',
        tool+': invalid delivery wait '+invalid);
    }
  }
  const status=(waitMs:unknown)=>parseDevelopmentCall('operation_status',{
    target,operationId:'550e8400-e29b-41d4-a716-446655440000',waitMs,
  });
  assert.equal(status(0).args.waitMs,0);
  assert.equal(status(10_000).args.waitMs,10_000);
  assert.throws(()=>status(10_001),(error:unknown)=>error instanceof ToolError);
  assert.throws(()=>parseDevelopmentCall('cancel_operation',{
    target,operationId:'550e8400-e29b-41d4-a716-446655440000',waitMs:1,
  }), (error:unknown)=>error instanceof ToolError);
});

test('S03-028/029 selected local read bounds, ranges, consistency and READ_SOURCE ceiling',async()=>{
  const f=await fixture('read',{files:[{path:'scratch/input',encoding:'utf8'}]});
  const local=await f.vfs.localView();
  const added=Array.from({length:62},(_,i)=>({
    path:'scratch/selected-'+String(i).padStart(2,'0'),
    bytes:new Uint8Array([65+(i%26)]),
  }));
  added.push({path:'scratch/multiline',bytes:new TextEncoder().encode('alpha\nbeta\n')});
  await f.vfs.writeLocalBatch(added,local.revision.value);
  const correctRevision=(await f.vfs.localView()).revision.value;
  const selected=[
    {path:'scratch/input',encoding:'utf8' as const,range:{unit:'bytes' as const,offset:0,length:1}},
    ...added.map(item=>({path:item.path,encoding:'utf8' as const})),
  ];
  assert.equal(selected.length,64);
  const target=f.context.envelope.target;
  const hash='a'.repeat(64);
  const accepted=parseDevelopmentCall('read',{target,files:selected,expectedLocalRevision:correctRevision});
  assert.equal((accepted.args.files as unknown[]).length,64);
  const result=await executeDevelopment({...f.context,envelope:{...f.context.envelope,args:accepted.args}}) as {files:{path:string;content?:string;error?:unknown}[]};
  assert.equal(result.files.length,64);
  assert.deepEqual(result.files.map(row=>row.path),selected.map(row=>row.path));
  assert.equal(result.files[0]?.content,'A');
  assert.equal(result.files[1]?.content,'A');
  assert.equal(result.files.at(-1)?.content,'alpha\nbeta\n');
  assert.ok(result.files.every(row=>!row.error));
  assert.deepEqual(f.permits,[],'Read must not authorize publication');
  const line=await executeDevelopment({...f.context,envelope:{...f.context.envelope,args:{
    files:[{path:'scratch/multiline',range:{unit:'lines',start:2,count:1}}],
    expectedLocalRevision:correctRevision,
  }}}) as {files:{content:string}[]};
  assert.match(line.files[0]?.content??'',/^beta/);
  assert.doesNotMatch(line.files[0]?.content??'',/alpha/);
  assert.throws(()=>parseDevelopmentCall('read',{target,files:[...selected,{path:'scratch/extra',encoding:'utf8'}]}),
    (error:unknown)=>error instanceof ToolError);
  f.context.envelope.args={files:[{path:'scratch/input',encoding:'utf8'}]};
  f.context.envelope.permissions=['WRITE_SOURCE'];
  await assert.rejects(executeDevelopment(f.context),
    (error:unknown)=>error instanceof BrowserError&&error.code==='SCOPE_DENIED');
  assert.deepEqual(f.permits,[]);
  f.context.envelope.permissions=['READ_SOURCE'];
  f.context.envelope.args={files:[{path:'scratch/input',encoding:'utf8'}],expectedLocalRevision:'0:'+hash};
  await assert.rejects(executeDevelopment(f.context),
    (error:unknown)=>error instanceof BrowserError&&error.code==='STALE_REVISION');
  assert.deepEqual(f.permits,[]);
});

test('R15 guarded filesystem and compute authorization enforce exact capability ceilings',async()=>{
  const shaA=await digest(new Uint8Array([65]));
  const zeroSha=await digest(new Uint8Array());
  type Permissions=DevelopmentContext['envelope']['permissions'];
  const read:Permissions=['READ_SOURCE'],write:Permissions=['WRITE_SOURCE'],
    both:Permissions=['READ_SOURCE','WRITE_SOURCE'];
  const denied=async(tool:string,args:Record<string,unknown>,ceilings:Permissions)=>{
    const f=await fixture(tool,args);
    f.context.envelope.permissions=ceilings;
    const original=(await f.vfs.localView()).revision.value;
    await assert.rejects(executeDevelopment(f.context,{execute:executeCompute}),
      (error:unknown)=>error instanceof BrowserError && error.code==='SCOPE_DENIED',
      tool+' must fail before any filesystem/provider effect');
    assert.equal((await f.vfs.localView()).revision.value,original);
    assert.deepEqual(f.permits,[]);
  };
  const removal={paths:[{path:'scratch/input',ifSha256:shaA}]};
  const move={moves:[{from:'scratch/input',to:'scratch/renamed',ifSha256:shaA,destination:'absent'}]};
  for (const ceiling of [read,write]) {
    await denied('delete',removal,ceiling);
    await denied('rename',move,ceiling);
  }
  const del=await fixture('delete',removal);
  del.context.envelope.permissions=both;
  const removed=await executeDevelopment(del.context) as {status:string};
  assert.equal(removed.status,'SUCCEEDED');
  assert.ok(!(await del.vfs.localView()).files.some(f=>f.path==='scratch/input'));
  assert.deepEqual(del.permits,['source-publication']);
  const ren=await fixture('rename',move);
  ren.context.envelope.permissions=both;
  const renamed=await executeDevelopment(ren.context) as {status:string};
  assert.equal(renamed.status,'SUCCEEDED');
  assert.deepEqual((await ren.vfs.localView()).files.map(f=>f.path),['scratch/renamed']);
  assert.equal(new TextDecoder().decode(await (await ren.vfs.localView()).read('scratch/renamed')),'A');
  assert.deepEqual(ren.permits,['source-publication']);

  const f=await fixture('write',{mode:'start',path:'scratch/empty-file',totalBytes:0,sha256:zeroSha,
    encoding:'utf8',ifAbsent:true});
  f.context.envelope.permissions=write;
  const started=await executeDevelopment(f.context) as {transferId:string};
  assert.match(started.transferId,/^[a-f0-9-]{36}$/);
  assert.deepEqual(f.permits,[]);
  assert.ok(!(await f.vfs.localView()).files.some(row=>row.path==='scratch/empty-file'),
    'Private staging must not publish a source file');
  f.context.envelope.args={mode:'commit',transferId:started.transferId};
  f.context.envelope.operationId='commit-operation';
  f.context.envelope.operationKey='k2.'+Date.now()+'.'+crypto.randomUUID();
  await assert.rejects(executeDevelopment(f.context),
    (error:unknown)=>error instanceof BrowserError&&error.code==='SCOPE_DENIED');
  f.context.envelope.permissions=both;
  const committed=await executeDevelopment(f.context) as {status:string};
  assert.equal(committed.status,'SUCCEEDED');
  assert.deepEqual(await (await f.vfs.localView()).read('scratch/empty-file'),new Uint8Array());
  assert.deepEqual(f.permits,['source-publication']);

  await denied('list_files',{directories:['scratch'],recursive:true},write);
  const listing=await fixture('list_files',{directories:['scratch'],recursive:true});
  listing.context.envelope.permissions=read;
  const adapter=listing.vfs.adapter as unknown as Record<string,unknown>;
  adapter.listSourceMetadata=async()=>[];
  const metadata=await executeDevelopment(listing.context) as {files:{path:string;content?:unknown}[]};
  assert.deepEqual(metadata.files.map(row=>row.path),['scratch/input']);
  assert.ok(metadata.files.every(row=>!Object.hasOwn(row,'content')));
  assert.deepEqual(listing.permits,[]);

  await denied('execute_js',{js:'return await fs.readTextFile("scratch/input")',
    access:{read:['scratch/input']}},['COMPUTE']);
  await denied('execute_js',{js:'await fs.writeTextFile("scratch/new","x"); return true',
    access:{write:['scratch/new']}},['COMPUTE']);
  const computation=await fixture('execute_js',{js:'return await fs.readTextFile("scratch/input")',
    access:{read:['scratch/input']}});
  computation.context.envelope.permissions=['COMPUTE','READ_SOURCE'];
  const result=await executeDevelopment(computation.context,{execute:executeCompute}) as {result:unknown};
  assert.equal(result.result,'A');
  assert.deepEqual(computation.permits,['read-view']);
});

test('100 QuickJS reads share a local read view and a denied publication leaves scratch unchanged', async () => {
  const input = {js:'let count=0; for(let i=0;i<100;i++) if(await fs.readTextFile("scratch/input")==="A") count++; return count;',
    access:{read:['scratch/input'],maxReads:100}};
  const f = await fixture('execute_js',input);
  const read = await executeDevelopment(f.context,{execute:executeCompute}) as {result:unknown};
  assert.equal(read.result,100);
  assert.deepEqual(f.permits,['read-view']);
  const denied = await fixture('execute_js',{js:'await fs.writeTextFile("scratch/output","x"); return 1;',
    access:{write:['scratch/output']}});
  denied.context.permit=async kind=>{
    denied.permits.push(kind);
    if (kind==='source-publication') throw new BrowserError('REVOKED','synthetic revoke');
  };
  await assert.rejects(executeDevelopment(denied.context,{execute:executeCompute}), /revok|staged write/i);
  assert.deepEqual((await denied.vfs.localView()).files.map(file=>file.path),['scratch/input']);
  assert.deepEqual(denied.permits,['read-view','source-publication']);
});

test('F09 directory-scoped compute lists metadata and hydrates only requested native bytes', async () => {
  const files = new Map(Array.from({length:100},(_,i) => ['src/file-'+i+'.txt', new Uint8Array([65+i%26])] as const));
  const f = await fixture('execute_js', {
    js: 'const paths=await fs.list("src"); let count=0; for(let i=0;i<100;i++) if(await fs.readTextFile("src/file-0.txt")==="A") count++; return {listed:paths.length,count};',
    access:{read:['src/'],maxReads:101},
  });
  const reads:string[][]=[];
  const adapter=f.vfs.adapter as unknown as Record<string,unknown>;
  adapter.listSourceMetadata=async()=>[
    {path:'main.pjs',bytes:null,sha256:null},
    {path:'index.html',bytes:null,sha256:null},
    ...[...files.keys()].map(path=>({path,bytes:1,sha256:null})),
  ];
  adapter.readSourceView=async(paths:string[],prefixes:string[])=>{
    assert.deepEqual(prefixes,[],'Directory permissions must not hydrate all matching source');
    reads.push(paths.slice());
    return new Map(paths.map(path=>[path,files.get(path)?.slice()??null]));
  };
  const result=await executeDevelopment(f.context,{execute:executeCompute}) as {result:unknown};
  assert.deepEqual(result.result,{listed:100,count:100});
  assert.deepEqual(reads,[['src/file-0.txt'],['src/file-0.txt']],
    'Only the selected asset is read, then reverified once before result publication.');
  assert.deepEqual(f.permits,['read-view']);
});

test('F09 lazy native read invalidates the view after a same-size edit to a previously selected file', async () => {
  const f=await fixture('execute_js',{
    js:'await fs.readTextFile("src/a.txt"); await fs.readTextFile("src/b.txt"); return "unexpected";',
    access:{read:['src/'],maxReads:3},
  });
  const files=new Map([['src/a.txt',new Uint8Array([65])],['src/b.txt',new Uint8Array([66])]]);
  const adapter=f.vfs.adapter as unknown as Record<string,unknown>;
  adapter.listSourceMetadata=async()=>[
    {path:'main.pjs',bytes:null,sha256:null},
    {path:'index.html',bytes:null,sha256:null},
    ...[...files.keys()].map(path=>({path,bytes:1,sha256:null})),
  ];
  adapter.readSourceView=async(paths:string[],prefixes:string[])=>{
    assert.deepEqual(prefixes,[]);
    if(paths.includes('src/b.txt'))files.set('src/a.txt',new Uint8Array([90]));
    return new Map(paths.map(path=>[path,files.get(path)?.slice()??null]));
  };
  await assert.rejects(executeDevelopment(f.context,{execute:executeCompute}),
    (error:unknown)=>(error as {code?:string}).code==='STALE_REVISION');
  assert.deepEqual(f.permits,['read-view']);
});

test('REM-R31 exact native compute paths share one immutable byte view and keep list metadata-only',async()=>{
  const files=new Map([['src/a.txt',new Uint8Array([65])],['src/b.txt',new Uint8Array([66])]]);
  const paths=[...files.keys()];
  async function run(js:string){
    const f=await fixture('execute_js',{js,access:{read:paths,maxReads:10}});
    const reads:string[][]=[];
    let remoteProofs=0;
    f.context.assertCurrent=async()=>{remoteProofs++;};
    f.context.assertLocalCurrent=()=>{};
    const adapter=f.vfs.adapter as unknown as Record<string,unknown>;
    adapter.listSourceMetadata=async()=>paths.map(path=>({path,bytes:1,sha256:null}));
    adapter.readSourceView=async(paths:string[],prefixes:string[])=>{
      assert.deepEqual(prefixes,[]);
      reads.push(paths.slice());
      return new Map(paths.map(path=>[path,files.get(path)?.slice()??null]));
    };
    const outcome=await executeDevelopment(f.context,{execute:executeCompute}) as {result:unknown};
    return {result:outcome.result,reads,remoteProofs};
  }
  const listing=await run('return await fs.list("src");');
  assert.deepEqual(listing.result,paths);
  assert.deepEqual(listing.reads,[]);
  const one=await run('return await fs.readTextFile("src/a.txt");');
  const two=await run('return (await fs.readTextFile("src/a.txt"))+(await fs.readTextFile("src/b.txt"));');
  assert.equal(one.result,'A');
  assert.equal(two.result,'AB');
  assert.deepEqual(one.reads,[paths,paths]);
  assert.deepEqual(two.reads,[paths,paths]);
  assert.equal(two.remoteProofs,one.remoteProofs);
});

test('Invalid batch tail has zero effects. Valid batch reports partial on a failing subsequent action.', async () => {
  const first={tool:'write',args:{files:[{path:'scratch/new',encoding:'utf8',content:'safe',ifAbsent:true}]}};
  const f=await fixture('batch',{actions:[first,{tool:'read',args:{files:[{path:'../../outside'}]}}]});
  await assert.rejects(executeDevelopment(f.context),
    (error:unknown)=>error instanceof BrowserError && error.code==='INVALID_INPUT');
  assert.deepEqual(f.permits,[]);
  const valid=await fixture('batch',{actions:[first,{tool:'read',args:{files:[{path:'scratch/new'}]}},
    {tool:'delete',args:{paths:[{path:'scratch/input',ifSha256:await digest('wrong')}]}}]});
  const partial=await executeDevelopment(valid.context) as {status:string;steps:unknown[]};
  assert.equal(partial.status,'PARTIAL');
  assert.equal(partial.steps.length,3);
  const grouped=await fixture('batch',{actions:[first,{tool:'write',args:{base:'previous',files:[
    {path:'scratch/new',encoding:'utf8',content:'updated'},
  ]}}]});
  const published=await executeDevelopment(grouped.context) as {status:string;steps:unknown[]};
  assert.equal(published.status,'SUCCEEDED');
  assert.equal(published.steps.length,2);
  assert.deepEqual(grouped.permits,['source-publication']);
  assert.equal(new TextDecoder().decode(await (await grouped.vfs.localView()).read('scratch/new')),'updated');
});

test('actual-pixel capture reports an unavailable interface and opens no surface',async()=>{
  const {JSDOM}=await import('jsdom');
  const {DevelopmentPreview}=await import('../../apps/extension/src/development-preview.js');
  const dom = new JSDOM('<iframe id="outputIframeEl"></iframe>');
  try {
    const f=await fixture('capture_page_image',{});
    const preview = new DevelopmentPreview({},dom.window.document,async()=> 'a'.repeat(64));
    await assert.rejects(preview.run('capture_page_image',{},f.context,{
      target:f.context.envelope.target,grantId:'grant',operationId:'operation',assertCurrent:()=>undefined,
      authorizePublication:async()=>{throw new Error('Unexpected publication');},
    }),{code:'UNSUPPORTED_INTERFACE',message:/No document-bound Firefox pixel capture port/});
    assert.deepEqual(f.permits,[]);
    preview.dispose();
  } finally { dom.window.close(); }
});

test('preview proof is cleared on document load and failed refresh',async()=>{
  const {JSDOM}=await import('jsdom');
  const {PreviewAdapter}=await import('../../apps/extension/src/preview.js');
  const dom=new JSDOM('<iframe id="outputIframeEl"></iframe>');
  try {
    const frame=dom.window.document.querySelector('iframe')!;
    let fail=false;
    const revision='a'.repeat(64);
    const preview=new PreviewAdapter({frame:()=>frame,revision:async()=>revision,requireDocumentProof:true,
      verified:{refresh:true},bridge:{
        refresh:async()=>({appliedRevision:fail?'b'.repeat(64):revision,
          previewGeneration:'document-1',consoleOutput:[],perchanceErrors:[],syntaxErrors:[]}),
        evaluate:async()=>({consoleOutput:[],perchanceErrors:[],syntaxErrors:[]}),
      },
    });
    await preview.refresh();
    assert.equal((await preview.freshness()).previewRevision,revision);
    const epoch=preview.currentEpoch();
    frame.dispatchEvent(new dom.window.Event('load'));
    assert.ok(preview.currentEpoch()>epoch);
    assert.equal((await preview.freshness()).pageFreshnessUnknown,true);
    await preview.refresh();
    fail=true;
    await assert.rejects(preview.refresh(),/did not attest/);
    assert.equal((await preview.freshness()).pageFreshnessUnknown,true);
    preview.dispose();
  } finally { dom.window.close(); }
});

test('Save uses the native revision and independent saved base, leaving a hold after uncertainty',async()=>{
  const {saveDevelopment}=await import('../../apps/extension/src/development-save.js');
  const f=await fixture('save_generator',{});
  f.context.envelope.permissions.push('SAVE');
  const identity={generatorId:'generator',slug:'fixture',draftId:''};
  const native={identity,files:{'main.pjs':new Uint8Array([65]),'index.html':new Uint8Array()},revision:'a'.repeat(64),
    dirty:true,saveState:'unsaved'};
  const saved={...native,revision:'b'.repeat(64)};
  const mock=f.vfs.adapter as unknown as Record<string,unknown>;
  mock.options={externalWritesVerified:true};
  mock.snapshot=async()=>native;
  let calls=0;
  mock.save=async (revision:string,context:{onDispatch:()=>Promise<void>})=>{
    assert.equal(revision,native.revision);
    await context.onDispatch();
    calls++;
    return {status:'UNKNOWN',revision,committed:[]};
  };
  await assert.rejects(saveDevelopment({intendedSourceRevision:native.revision,expectedSavedRevision:'c'.repeat(64)},
    f.context,async()=>saved),/saved base/);
  assert.equal(calls,0);
  const result=await saveDevelopment({intendedSourceRevision:native.revision,expectedSavedRevision:saved.revision},f.context,async()=>saved);
  assert.equal(result.status,'UNKNOWN');
  assert.equal((await f.vfs.unresolved()).length,1);
  await assert.rejects(saveDevelopment({intendedSourceRevision:native.revision,expectedSavedRevision:saved.revision},
    f.context,async()=>saved),/Reconcile/);
  assert.equal(calls,1);
});

test('F12 verified public import stores bytes and a revision-pinned private receipt atomically',async()=>{
  const args={generators:[{slug:'fixture'}],timeoutMs:5000};
  const f=await fixture('fetch_generator',args);
  f.context.envelope.resultPublicationVersion=1;
  let publicationProof:ResultPublication|undefined;
  const permit=f.context.permit;
  f.context.permit=(kind,hash,action)=>{
    if(kind==='source-publication')publicationProof=action?.resultPublication;
    return permit(kind,hash,action);
  };
  const source={generator:{id:42,name:'fixture',modelText:'output = fixture',
    outputTemplate:'<p>fixture</p>',srcManifest:{}}};
  let calls=0;
  const fetcher=(async(input:string|URL|Request,init?:RequestInit)=>{
    calls++;
    assert.equal(init?.credentials,'omit');
    assert.equal(init?.redirect,'error');
    assert.match(String(input),/getGeneratorPageData/);
    return Response.json(source);
  }) as typeof fetch;
  const result=await executeDevelopment(f.context,undefined,fetcher) as {
    imports:Array<{slug:string;revision:string;files:Array<{path:string;sha256:string;bytes:number}>}>};
  assert.equal(calls,4);
  assert.equal(result.imports.length,1);
  assert.equal(result.imports[0]?.slug,'fixture');
  assert.deepEqual(f.permits,['public-get','source-publication']);
  const view=await f.vfs.localView();
  const receipt=JSON.parse(new TextDecoder().decode(await view.read('imports/fixture/perch-receipt.json')));
  assert.match(receipt.snapshotId,/^[a-f0-9]{64}$/);
  assert.equal(receipt.materialization,'complete');
  assert.deepEqual(view.files.map(x=>x.path).sort(),[
    'imports/fixture/index.html','imports/fixture/main.pjs',
    'imports/fixture/perch-receipt.json',
    receipt.manifestPath,
    receipt.sourcePrefix+'index.html',receipt.sourcePrefix+'main.pjs',
    'scratch/input',
  ].sort());
  assert.deepEqual(JSON.parse(new TextDecoder().decode(await view.read(receipt.manifestPath))),receipt);
  assert.ok(publicationProof);
  assert.deepEqual(expandImportPublication(publicationProof)?.sort(),view.files.filter(row=>row.path.startsWith('imports/'))
    .map(({path,sha256})=>[path,sha256]).sort());
  assert.equal(receipt.revision,result.imports[0]?.revision);
  assert.deepEqual(receipt.files.map((x:{path:string})=>x.path).sort(),['index.html','main.pjs']);
  for (const row of receipt.files as Array<{path:string;sha256:string;bytes:number}>) {
    const bytes=await view.read('imports/fixture/'+row.path);
    assert.equal(bytes.length,row.bytes);
    assert.equal(await digest(bytes),row.sha256);
    assert.deepEqual(await view.read(receipt.sourcePrefix+row.path),bytes);
  }
});

test('F12 immutable snapshots retain prior public revisions while advancing only current Slug',async()=>{
  const f=await fixture('fetch_generator',{generators:[{slug:'fixture'}],timeoutMs:5000});
  let generation=0;
  const publicSource=(n:number)=>({generator:{id:42,name:'fixture',modelText:'output = version-'+n,
    outputTemplate:'<p>fixture</p>',srcManifest:{}}});
  const fetcher=(async()=>Response.json(publicSource(Math.floor(generation++/4)))) as typeof fetch;
  const first=await executeDevelopment(f.context,undefined,fetcher) as {imports:Array<{manifestPath:string;sourcePrefix:string;snapshotId:string}>};
  const receipt1=first.imports[0]!;
  const old=await f.vfs.localView();
  const prior=await old.read(receipt1.sourcePrefix+'main.pjs');
  assert.equal(new TextDecoder().decode(prior),'output = version-0');
  f.context.envelope.operationId='second-import';
  const next=await executeDevelopment(f.context,undefined,fetcher) as {imports:Array<{manifestPath:string;sourcePrefix:string;snapshotId:string}>};
  const receipt2=next.imports[0]!;
  assert.notEqual(receipt2.snapshotId,receipt1.snapshotId);
  const latest=await f.vfs.localView();
  assert.deepEqual(await latest.read(receipt1.sourcePrefix+'main.pjs'),prior);
  assert.equal(new TextDecoder().decode(await latest.read('imports/fixture/main.pjs')),'output = version-1');
  assert.equal(new TextDecoder().decode(await latest.read(receipt2.sourcePrefix+'main.pjs')),'output = version-1');
  assert.deepEqual(JSON.parse(new TextDecoder().decode(await latest.read(receipt1.manifestPath))).snapshotId,receipt1.snapshotId);
  assert.deepEqual(JSON.parse(new TextDecoder().decode(await latest.read(receipt2.manifestPath))).snapshotId,receipt2.snapshotId);
  assert.deepEqual(JSON.parse(new TextDecoder().decode(await latest.read('imports/fixture/perch-receipt.json'))).snapshotId,receipt2.snapshotId);
});

test('F12 conflicting archive bytes fail before publication and leave active receipt unchanged',async()=>{
  const f=await fixture('fetch_generator',{generators:[{slug:'fixture'}],timeoutMs:5000});
  const source={generator:{id:42,name:'fixture',modelText:'output = immutable',outputTemplate:'<p>fixture</p>',srcManifest:{}}};
  const fetcher=(async()=>Response.json(source)) as typeof fetch;
  const result=await executeDevelopment(f.context,undefined,fetcher) as {imports:Array<{sourcePrefix:string}>};
  const before=await f.vfs.localView();
  const original=await before.read('imports/fixture/perch-receipt.json');
  await assert.rejects(f.vfs.publishImportedFiles(['fixture'],{
    [result.imports[0]!.sourcePrefix+'main.pjs']:new TextEncoder().encode('output = IMMUTABLE'),
  },before.revision.value,'bad-import'),
    (error:unknown)=>(error as {code?:string}).code==='STORAGE_CORRUPT');
  const after=await f.vfs.localView();
  assert.equal(after.revision.value,before.revision.value);
  assert.deepEqual(await after.read('imports/fixture/perch-receipt.json'),original);
  assert.equal(new TextDecoder().decode(await after.read(result.imports[0]!.sourcePrefix+'main.pjs')),'output = immutable');
});

test('F12 timeout aborts verified public snapshot before any imported bytes or publication permit',async()=>{
  const args={generators:[{slug:'fixture'}],timeoutMs:80};
  const f=await fixture('fetch_generator',args);
  const pending=(async(_url:string|URL|Request,init?:RequestInit)=>new Promise<Response>((_resolve,reject)=>{
    if(init?.signal?.aborted) return reject(new Error('Aborted'));
    init?.signal?.addEventListener('abort',()=>reject(new Error('Aborted')),{once:true});
  })) as typeof fetch;
  await assert.rejects(executeDevelopment(f.context,undefined,pending),
    (error)=>(error as {code:string}).code==='TIMEOUT');
  assert.deepEqual(f.permits,['public-get']);
  assert.deepEqual((await f.vfs.localView()).files.map(x=>x.path),['scratch/input']);
});

test('fetch_url tuple and homogeneous singleton preserve the canonical JSON contract', () => {
  const canonical = browserToolSchemas.fetch_url;
  const [getAlternative, currentPost] = canonical.shape.requests.options;
  // Use the actual method-specific item validators, not a handwritten copy.
  const postAlternative: z.ZodType = currentPost;
  const postItem = postAlternative instanceof z.ZodTuple ? postAlternative.def.items[0]
    : postAlternative instanceof z.ZodArray ? postAlternative.element : undefined;
  assert.ok(postItem);
  const original = canonical.extend({requests: z.union([getAlternative, z.tuple([postItem])])});
  const replacement = canonical.extend({requests: z.union([getAlternative, z.array(postItem).min(1).max(1)])});
  const target = 'w2.workspace.1.1';
  const operationKey = 'k2.1795968000000.550e8400-e29b-41d4-a716-446655440000';
  const get = (i = 0) => ({url:'https://example.com/data',path:'scratch/get-'+i,ifAbsent:true});
  const post = (i = 0) => ({method:'POST',url:'https://example.com/data',path:'scratch/post-'+i,body:'payload',ifAbsent:true});
  const getWith = (fields: Record<string, unknown>) => ({...get(), ...fields});
  const postWith = (fields: Record<string, unknown>) => ({...post(), ...fields});
  const {body: _body, ...noBody} = post();
  const {ifAbsent: _absent, ...noPrecondition} = get();
  const fixtures: Array<[string, Record<string, unknown>, boolean]> = [
    ['GET omitted', {requests:[get()]}, true],
    ['GET explicit', {requests:[getWith({method:'GET'})]}, true],
    ['eight GET', {requests:Array.from({length:8},(_,i)=>get(i))}, true],
    ['nine GET', {requests:Array.from({length:9},(_,i)=>get(i))}, false],
    ['POST', {requests:[post()]}, true],
    ['empty body', {requests:[postWith({body:''})]}, true],
    ['two POST', {requests:[post(),post(1)]}, false],
    ['eight POST', {requests:Array.from({length:8},(_,i)=>post(i))}, false],
    ['GET then POST', {requests:[get(),post()]}, false],
    ['POST then GET', {requests:[post(),get()]}, false],
    ['empty', {requests:[]}, false],
    ['not array', {requests:get()}, false],
    ['null array', {requests:null}, false],
    ['null element', {requests:[null]}, false],
    ['malformed element', {requests:[42]}, false],
    ['unsupported method', {requests:[getWith({method:'PUT'})]}, false],
    ['GET body', {requests:[getWith({body:'x'})]}, false],
    ['POST missing body', {requests:[noBody]}, false],
    ['POST nonstring body', {requests:[postWith({body:0})]}, false],
    ['governed src destination', {requests:[getWith({path:'src/out'})]}, true],
    ['native panel destination', {requests:[getWith({path:'main.pjs'})]}, false],
    ['import destination', {requests:[getWith({path:'imports/public/out'})]}, false],
    ['traversal', {requests:[postWith({path:'scratch/../out'})]}, false],
    ['missing precondition', {requests:[noPrecondition]}, false],
    ['conflicting precondition', {requests:[getWith({ifSha256:'a'.repeat(64)})]}, false],
    ['malformed hash', {requests:[{...noPrecondition,ifSha256:'X'.repeat(64)}]}, false],
    ['false ifAbsent', {requests:[postWith({ifAbsent:false})]}, false],
    ['digest precondition', {requests:[{...noPrecondition,ifSha256:'a'.repeat(64)}]}, true],
    ['unknown property', {requests:[postWith({headers:{}})]}, false],
    ['unknown root property', {requests:[get()],unknown:true}, false],
    ['minimum timeout', {requests:[get()],timeoutMs:1}, true],
    ['maximum timeout', {requests:[get()],timeoutMs:3_600_000}, true],
    ['zero timeout', {requests:[get()],timeoutMs:0}, false],
    ['excess timeout', {requests:[get()],timeoutMs:3_600_001}, false],
    ['fractional timeout', {requests:[get()],timeoutMs:1.5}, false],
  ];
  for (const [label, raw, valid] of fixtures) {
    const before = original.safeParse(raw), after = replacement.safeParse(raw), actual = canonical.safeParse(raw);
    assert.equal(before.success,valid,label);
    assert.equal(after.success,valid,label);
    assert.equal(actual.success,valid,label);
    const call = {...raw, target, operationKey};
    if (before.success && after.success && actual.success) {
      assert.deepEqual(after.data,before.data,label);
      assert.deepEqual(actual.data,before.data,label);
      assert.equal(JSON.stringify(after.data),JSON.stringify(before.data),label);
      const parsed = parseDevelopmentCall('fetch_url',call);
      assert.deepEqual(parsed.args,before.data,label);
      assert.equal(JSON.stringify(parsed.args),JSON.stringify(before.data),label);
      const requestedPost = Array.isArray(raw.requests) && raw.requests.some((request:unknown)=>
        typeof request==='object' && request!==null && 'method' in request && request.method==='POST');
      const governed=Array.isArray(raw.requests)&&raw.requests.some((request:unknown)=>
        !!request&&typeof request==='object'&&'path' in request&&typeof request.path==='string'&&request.path.startsWith('src/'));
      const expected=['FETCH_PUBLIC','WRITE_SOURCE',...(governed?['READ_SOURCE']:[]),...(requestedPost?['FETCH_POST']:[])];
      assert.deepEqual(requiredPermissionsV2('fetch_url',before.data),expected,label);
      assert.deepEqual(requiredPermissionsV2('fetch_url',after.data),expected,label);
      assert.deepEqual(requiredPermissionsV2('fetch_url',parsed.args),expected,label);
    } else {
      assert.throws(()=>parseDevelopmentCall('fetch_url',call), (e:unknown)=>e instanceof ToolError && e.code==='INVALID_INPUT',label);
    }
  }
  for (const delivery of [{operationKey},{target},{target:'invalid',operationKey},{target,operationKey:'invalid'}]) {
    assert.throws(()=>parseDevelopmentCall('fetch_url',{requests:[get()],...delivery}),
      (e:unknown)=>e instanceof ToolError && e.code==='INVALID_INPUT');
  }
  const boundaries: Array<[unknown,boolean]> = [
    [{requests:[getWith({url:''})]},false],
    [{requests:[getWith({url:'x'.repeat(2048)})]},true],
    [{requests:[getWith({url:'x'.repeat(2049)})]},false],
    [{requests:[getWith({path:'scratch/'+'a'.repeat(504)})]},true],
    [{requests:[getWith({path:'scratch/'+'a'.repeat(505)})]},false],
    [{requests:[postWith({body:'x'.repeat(262144)})]},true],
    [{requests:[postWith({body:'x'.repeat(262145)})]},false],
  ];
  for (const [raw,valid] of boundaries) {
    assert.equal(original.safeParse(raw).success,valid);
    assert.equal(replacement.safeParse(raw).success,valid);
    assert.equal(canonical.safeParse(raw).success,valid);
  }
  const maxBody = {requests:[postWith({body:'x'.repeat(262144)})]};
  assert.equal(parseDevelopmentCall('fetch_url',{...maxBody,target,operationKey}).name,'fetch_url');
  const envelopeOverflow = {requests:[postWith({body:'é'.repeat(262144)})]};
  assert.ok(canonical.safeParse(envelopeOverflow).success);
  assert.throws(()=>parseDevelopmentCall('fetch_url',{...envelopeOverflow,target,operationKey}),
    (e:unknown)=>e instanceof ToolError && e.code==='LIMIT_EXCEEDED');
});

test('fetch_url invalid requests and missing POST authorization cannot reach network or effect permits',async()=>{
  const get = (i=0)=>({url:'https://example.com/data',path:'scratch/get-'+i,ifAbsent:true});
  const post = (i=0)=>({method:'POST',url:'https://example.com/data',path:'scratch/post-'+i,body:'',ifAbsent:true});
  const f=await fixture('fetch_url',{requests:[get()]});
  await f.store.set('perch:fetch-approved-hosts',['example.com']);
  const calls: Array<{method:string|undefined;body:unknown}>=[];
  const effectDigests: string[]=[];
  f.context.permit=async(kind,value)=>{
    f.permits.push(kind);
    if(kind==='public-get'||kind==='public-post') effectDigests.push(value);
  };
  const fetcher: typeof fetch = async (_input,init)=>{
    calls.push({method:init?.method,body:init?.body});
    return new Response('fixture');
  };
  const before=(await f.vfs.localView()).revision.value;
  f.context.envelope.permissions.push('FETCH_POST');
  for(const requests of [[get(),post()],[post(),get()],[post(),post(1)],[],Array.from({length:9},(_,i)=>get(i))]){
    f.context.envelope.args={requests};
    await assert.rejects(executeDevelopment(f.context,undefined,fetcher),
      (e:unknown)=>e instanceof BrowserError && e.code==='INVALID_INPUT');
  }
  f.context.envelope.tool='batch';
  f.context.envelope.args={actions:[{tool:'fetch_url',args:{requests:[post()]}}]};
  await assert.rejects(executeDevelopment(f.context,undefined,fetcher),
    (e:unknown)=>e instanceof BrowserError && e.code==='INVALID_INPUT');
  f.context.envelope.tool='fetch_url';
  f.context.envelope.args={requests:[post()]};
  f.context.envelope.permissions=f.context.envelope.permissions.filter(p=>p!=='FETCH_POST');
  await assert.rejects(executeDevelopment(f.context,undefined,fetcher),
    (e:unknown)=>e instanceof BrowserError && e.code==='SCOPE_DENIED');
  f.context.envelope.args={requests:[{...get(),url:'https://unapproved.example.com/data'}]};
  await assert.rejects(executeDevelopment(f.context,undefined,fetcher),{code:'SCOPE_DENIED'});
  f.context.envelope.args={requests:[{...get(),url:'http://example.com/data'}]};
  await assert.rejects(executeDevelopment(f.context,undefined,fetcher),{code:'PATH_DENIED'});
  f.context.envelope.args={requests:[{...get(),path:'scratch/input'}]};
  await assert.rejects(executeDevelopment(f.context,undefined,fetcher),{code:'STALE_REVISION'});
  assert.deepEqual(calls,[]);
  assert.deepEqual(f.permits,[]);
  assert.deepEqual(effectDigests,[]);
  assert.equal((await f.vfs.localView()).revision.value,before);
  f.context.envelope.args={requests:[get()]};
  await executeDevelopment(f.context,undefined,fetcher);
  assert.deepEqual(calls,[{method:'GET',body:undefined}]);
  assert.deepEqual(f.permits,['public-get','source-publication']);
  f.context.envelope.permissions.push('FETCH_POST');
  f.context.envelope.operationId='post-operation';
  f.context.envelope.args={requests:[post()]};
  await executeDevelopment(f.context,undefined,fetcher);
  assert.deepEqual(calls,[{method:'GET',body:undefined},{method:'POST',body:''}]);
  assert.deepEqual(f.permits,['public-get','source-publication','public-post','source-publication']);
  assert.deepEqual(effectDigests,[
    await digest(JSON.stringify(browserToolSchemas.fetch_url.parse({requests:[get()]}).requests)),
    await digest(JSON.stringify(browserToolSchemas.fetch_url.parse({requests:[post()]}).requests)),
  ]);
  const partial=await fixture('fetch_url',{requests:[post(2)]});
  await partial.store.set('perch:fetch-approved-hosts',['example.com']);
  partial.context.envelope.permissions.push('FETCH_POST');
  partial.context.permit=async kind=>{
    partial.permits.push(kind);
    if(kind==='source-publication') throw new BrowserError('SCOPE_DENIED','Synthetic publication denied.');
  };
  const partialBefore=(await partial.vfs.localView()).revision.value;
  await assert.rejects(executeDevelopment(partial.context,undefined,fetcher),
    {code:'PARTIAL_EFFECT',effectState:'PARTIAL'});
  assert.deepEqual(partial.permits,['public-post','source-publication']);
  assert.deepEqual(calls,[{method:'GET',body:undefined},{method:'POST',body:''},{method:'POST',body:''}]);
  assert.equal((await partial.vfs.localView()).revision.value,partialBefore);
});

test('REM-R12 grouped publication records its committed suffix before any member ledger write',async()=>{
  const first='scratch/first',second='scratch/second',content='committed by the group';
  const args={actions:[
    {tool:'write',args:{files:[{path:first,encoding:'utf8',content,ifAbsent:true}]}},
    {tool:'rename',args:{base:'previous',moves:[{from:first,to:second,destination:'absent'}]}},
  ]};
  for(const failed of ['receipt','first','second'] as const){
    const f=await fixture('batch',args),events:string[]=[];
    let beforeReceiptRevision:string|undefined;
    f.context.recordBatchPublication=async receipt=>{
      events.push('receipt');
      assert.deepEqual(receipt,{firstStep:0,stepCount:2,state:'COMMITTED_VERIFIED',committed:[1],uncertain:[],
        revision:(await f.vfs.localView()).revision.value});
      beforeReceiptRevision=receipt.revision;
      if(failed==='receipt')throw Error('test group receipt acknowledgement lost');
    };
    f.context.recordStep=async step=>{
      events.push(step.status);
      if(failed==='first'&&step.status==='DISCARDED'||failed==='second'&&step.status==='SUCCEEDED')
        throw Error('test member receipt acknowledgement lost');
    };
    await assert.rejects(executeDevelopment(f.context),{effectState:'PARTIAL'},failed);
    const expected=['STAGED','STAGED','receipt'];
    if(failed!=='receipt')expected.push('DISCARDED');
    if(failed==='second')expected.push('SUCCEEDED');
    assert.deepEqual(events,expected);
    assert.deepEqual(f.permits,['source-publication']);
    const view=await f.vfs.localView();
    assert.equal(view.revision.value,beforeReceiptRevision);
    assert.ok(!view.files.some(file=>file.path===first));
    assert.equal(new TextDecoder().decode(await view.read(second)),content);
  }
});

test('REM-R12 confirmed POST response survives body, formatting and receipt faults without replay',async t=>{
  for(const failure of ['body-limit','receipt','base64','hash'] as const){
    const path='scratch/post-result',request={method:'POST',url:'https://example.com/data',path,body:'test',ifAbsent:true};
    const f=await fixture('fetch_url',{requests:[request]});
    await f.store.set('perch:fetch-approved-hosts',['example.com']);
    f.context.envelope.permissions.push('FETCH_POST');
    const before=(await f.vfs.localView()).revision.value,events:string[]=[];
    let cancelled=false;
    const stream=new ReadableStream<Uint8Array>({
      start(controller){controller.enqueue(Uint8Array.of(1,2,3));if(failure!=='body-limit'&&failure!=='receipt')controller.close();},
      cancel(){cancelled=true;},
    });
    f.context.recordPostResponse=async status=>{
      assert.equal(status,202);
      events.push('accepted');
      if(failure==='receipt')throw new Error('test journal unavailable');
      if(failure==='base64')t.mock.method(globalThis,'btoa',()=>{throw new Error('test encoder failure');});
      if(failure==='hash')t.mock.method(crypto.subtle,'digest',async()=>{throw new Error('test digest failure');});
    };
    await assert.rejects(executeDevelopment(f.context,undefined,async()=>{
      events.push('post');
      return new Response(stream,{status:202,headers:failure==='body-limit'?{'content-length':'16777217'}:{}});
    }),{code:'PARTIAL_EFFECT',effectState:'PARTIAL'},failure);
    t.mock.restoreAll();
    assert.deepEqual(events,['post','accepted']);
    assert.deepEqual(f.permits,['public-post']);
    assert.equal((await f.vfs.localView()).revision.value,before);
    if(failure==='body-limit'||failure==='receipt')assert.equal(cancelled,true);
  }
});

test('REM-R08 POST cannot dispatch after its original deadline or cancellation',async t=>{
  let elapsed=0;
  const wall=Date.now();
  t.mock.method(Date,'now',()=>wall);
  t.mock.method(performance,'now',()=>elapsed);
  for(const delay of [4_999,5_000,5_001,'cancelled'] as const){
    const path='scratch/post-result';
    const f=await fixture('fetch_url',{requests:[{method:'POST',url:'https://example.com/data',path,body:'fixture',ifAbsent:true}]});
    await f.store.set('perch:fetch-approved-hosts',['example.com']);
    f.context.envelope.permissions.push('FETCH_POST');
    const stop=new AbortController();
    f.context.signal=stop.signal;
    let delayed=false,posts=0;
    f.context.permit=async kind=>{
      f.permits.push(kind);
      return retainSegmentPermit({issuedAt:wall,expiresAt:wall+5_000},()=>{},()=>false);
    };
    f.context.assertCurrent=async()=>{
      if(f.permits[0]==='public-post'&&!delayed){
        delayed=true;
        if(delay==='cancelled')stop.abort();
        else elapsed+=delay;
      }
    };
    const result=executeDevelopment(f.context,undefined,async(_url,request)=>{
      assert.equal(request?.method,'POST');
      posts++;
      return new Response('fixture response',{status:202});
    });
    if(delay===4_999){
      assert.equal((await result as {status:string}).status,'SUCCEEDED');
      assert.deepEqual(f.permits,['public-post','source-publication']);
      assert.equal(new TextDecoder().decode(await (await f.vfs.localView()).read(path)),'fixture response');
    }else{
      await assert.rejects(result,{code:delay==='cancelled'?'CANCELLED':'TIMEOUT'});
      assert.deepEqual(f.permits,['public-post']);
      assert.ok(!(await f.vfs.localView()).files.some(file=>file.path===path));
    }
    assert.equal(posts,delay===4_999?1:0);
  }
});

test('REM-R28 governed retrieval checks all permission intersections before storage or network access',async()=>{
  const permissions=['READ_SOURCE','WRITE_SOURCE','FETCH_PUBLIC','FETCH_POST'] as const;
  const native={url:'https://fixture.example.org/data',path:'src/fetched',ifAbsent:true as const};
  const f=await fixture('fetch_url',{requests:[native]});
  let observed=0;
  f.vfs.adapter.probe=async()=>{observed++;throw Error('Native source must not be inspected.');};
  f.vfs.localView=async()=>{observed++;throw Error('Private source must not be inspected.');};
  const fetcher:typeof fetch=async()=>{observed++;throw Error('Denied fixture reached the network.');};
  for(const method of ['GET','POST'] as const){
    for(const prefix of ['src/','scratch/'] as const){
      const args={requests:[{...native,path:prefix+'fetched',method,...(method==='POST'?{body:'synthetic'}:{})}]};
      const expected=['FETCH_PUBLIC','WRITE_SOURCE',...(prefix==='src/'?['READ_SOURCE']:[]),...(method==='POST'?['FETCH_POST']:[])];
      assert.deepEqual(requiredPermissionsV2('fetch_url',args),expected);
      f.context.envelope.args=args;
      for(let bits=0;bits<16;bits++){
        const present=permissions.filter((_,index)=>Boolean(bits&(1<<index)));
        f.context.envelope.permissions=present;
        if(!expected.every(permission=>present.some(value=>value===permission)))
          await assert.rejects(executeDevelopment(f.context,undefined,fetcher),{code:'SCOPE_DENIED'});
      }
    }
    f.context.envelope.args={requests:[{...native,path:'imports/fixture/file',method,...(method==='POST'?{body:'synthetic'}:{})}]};
    f.context.envelope.permissions=[...permissions];
    await assert.rejects(executeDevelopment(f.context,undefined,fetcher),{code:'INVALID_INPUT'});
  }
  assert.equal(observed,0);
  assert.deepEqual(f.permits,[]);
});

test('fetch_url generated and projected discovery schema uses homogeneous arrays',()=>{
  const tool=developmentToolDefinitions.find(t=>t.name==='fetch_url');
  assert.ok(tool);
  const projected=discoveryInputSchema(tool.inputSchema);
  console.log('FETCH_URL_GENERATED '+JSON.stringify(tool.inputSchema));
  console.log('FETCH_URL_PROJECTED '+JSON.stringify(projected));
  const props=JSON.parse(JSON.stringify(projected)).properties;
  assert.ok(props);
  const alternatives=props.requests.anyOf;
  assert.equal(alternatives.length,2);
  for(const [index,max] of [[0,8],[1,1]] as const){
    const array=alternatives[index];
    assert.equal(array.type,'array');
    assert.equal(array.minItems,1);
    assert.equal(array.maxItems,max);
    assert.ok(array.items && typeof array.items==='object' && !Array.isArray(array.items),
      'fetch_url requests.anyOf['+index+'].items must be a schema object');
    assert.equal(array.items.type,'object');
    assert.equal(array.items.properties.method.const,index===0?'GET':'POST');
    assert.equal(Object.hasOwn(array.items.properties,'body'),index===1);
    assert.equal(array.items.required.includes('method'),index===1);
    assert.equal(array.items.required.includes('body'),index===1);
  }
  assert.deepEqual(JSON.parse(JSON.stringify(projected)).required,['target','requests','operationKey']);
});

test('COMPUTE-003 guest staging does not publish on worker failure, malformed receipt or late callback',async()=>{
  const args={js:'return 1;',access:{write:['scratch/output']}};
  for(const mode of ['failure','malformed','late'] as const){
    const f=await fixture('execute_js',args);
    let late:(()=>Promise<unknown>)|undefined;
    await assert.rejects(executeDevelopment(f.context,{execute:async options=>{
      const revision=await options.files.revision();
      const stage=()=>options.files.writeBatch([{path:'scratch/output',bytes:new Uint8Array([88])}],revision);
      late=stage;
      if(mode!=='late'){
        await stage();
        assert.deepEqual((await f.vfs.localView()).files.map(file=>file.path),['scratch/input']);
        assert.deepEqual(f.permits,['read-view']);
      }
      if(mode==='malformed')return {result:1,consoleOutput:[],filesWritten:[],effects:[]};
      throw new ExecutionError('TIMEOUT','synthetic Worker failure','UNKNOWN');
    }}),(error:unknown)=>error instanceof ExecutionError&&error.effectState==='NONE');
    assert.ok(late);
    await assert.rejects(late(),{code:'SCOPE_DENIED'});
    assert.deepEqual((await f.vfs.localView()).files.map(file=>file.path),['scratch/input']);
    assert.deepEqual(f.permits,['read-view']);
  }
});

test('REM-R12 untrusted compute errors cannot claim a privileged effect before publication',async()=>{
  const args={js:'return 1;',access:{write:['scratch/output']}};
  for(const code of ['EFFECT_UNKNOWN','PARTIAL_EFFECT','STORAGE_EFFECT_UNKNOWN']){
    const f=await fixture('execute_js',args);
    f.context.observePublication=()=>assert.fail('Staged guest data reached a trusted publication boundary.');
    await assert.rejects(executeDevelopment(f.context,{execute:async options=>{
      const revision=await options.files.revision();
      await options.files.writeBatch([{path:'scratch/output',bytes:Uint8Array.of(42)}],revision);
      throw new ExecutionError(code,'Untrusted Worker failure','PARTIAL');
    }}),{code:'COMPUTE_GUEST_ERROR',effectState:'NONE'});
    assert.deepEqual(f.permits,['read-view']);
    assert.deepEqual((await f.vfs.localView()).files.map(row=>row.path),['scratch/input']);
  }
});

test('COMPUTE-003 successful guest publishes exactly once after Worker result and reports actual revision',async()=>{
  const f=await fixture('execute_js',{js:'await fs.writeTextFile("scratch/output","X");return 7;',
    access:{write:['scratch/output']}});
  const result=await executeDevelopment(f.context,{execute:async options=>{
    const answer=await executeCompute(options);
    assert.deepEqual((await f.vfs.localView()).files.map(file=>file.path),['scratch/input']);
    assert.deepEqual(f.permits,['read-view']);
    return answer;
  }}) as {result:unknown;filesWritten:string[];effects:{revision:string}[]};
  const view=await f.vfs.localView();
  assert.equal(result.result,7);
  assert.deepEqual(result.filesWritten,['scratch/output']);
  assert.deepEqual(await view.read('scratch/output'),new Uint8Array([88]));
  assert.deepEqual(f.permits,['read-view','source-publication']);
  assert.equal(result.effects[0]?.revision,view.revision.value);
});


test('C20 diagnostics fence revocation and epoch, retain explicit collector loss and reject future cursor',async()=>{
  const {JSDOM}=await import('jsdom');
  const {DevelopmentPreview}=await import('../../apps/extension/src/development-preview.js');
  const dom=new JSDOM('<iframe id="outputIframeEl"></iframe>');
  const p=new DevelopmentPreview({},dom.window.document,async()=> 'a'.repeat(64));
  try {
    const f=await fixture('preview_diagnostics',{});
    const scope={target:f.context.envelope.target,grantId:'grant',operationId:'operation',
      assertCurrent:()=>undefined,authorizePublication:async()=>{throw Error('Unexpected publication');}};
    let revoked=false;
    f.context.assertCurrent=async()=>{if(revoked)throw new Error('revoked');};
    p.preview.call=async()=>{revoked=true;return {consoleOutput:['must not persist']};};
    await assert.rejects(p.run('preview_diagnostics',{},f.context,scope),/revoked/);
    revoked=false;
    p.preview.call=async()=>({consoleOutput:['Bearer secret','access_token=secret','https://example.org/?secret=1'],
      diagnosticsDropped:7,diagnosticsAvailability:{syntax:'unavailable'},sourceRevision:'a'.repeat(64),pageFreshnessUnknown:true});
    const result=await p.run('preview_diagnostics',{},f.context,scope) as {entries:{sequence:number;content:string}[];dropped:number;nextCursor:{previewEpoch:number;lastSequence:number}};
    assert.equal(result.entries.length,3);
    assert.equal(result.dropped,7);
    assert.ok(result.entries.every(e=>!e.content.includes('secret')));
    p.preview.call=async()=>({perchanceErrors:[{message:'runtime',nested:{password:'private fixture value'},line:7}],
      diagnosticsDropped:7,diagnosticsAvailability:{syntax:'unavailable'}});
    const nested=await p.run('preview_diagnostics',{cursor:result.nextCursor},f.context,scope) as {entries:{content:string}[]};
    assert.equal(nested.entries.length,1);
    assert.deepEqual(JSON.parse(nested.entries[0]!.content),{message:'runtime',nested:{password:'[redacted]'},line:7});
    await assert.rejects(p.run('preview_diagnostics',{cursor:{...result.nextCursor,lastSequence:999}},f.context,scope),{code:'INVALID_INPUT'});
    p.preview.call=async()=>{dom.window.document.querySelector('iframe')!.dispatchEvent(new dom.window.Event('load'));return {consoleOutput:['stale']};};
    await assert.rejects(p.run('preview_diagnostics',{},f.context,scope),{code:'STALE_EPOCH'});
  } finally {p.dispose();dom.window.close();}
});

test('FS-005 transfer start admission rejects invalid destination preconditions', () => {
  const target='w2.workspace.1.1', operationKey='k2.'+Date.now()+'.'+crypto.randomUUID();
  const sha256='a'.repeat(64), expectedLocalRevision='1:'+sha256;
  const start={target,operationKey,mode:'start',path:'scratch/example',totalBytes:0,sha256,encoding:'utf8'};
  for (const invalid of [
    {}, {expectedSourceRevision:sha256}, {ifAbsent:true,ifSha256:sha256},
    {path:'main.pjs',ifAbsent:true}, {path:'index.html',ifAbsent:true},
    {path:'src/example',expectedLocalRevision}
  ]) assert.throws(()=>parseDevelopmentCall('write',{...start,...invalid}),
    (error:unknown)=>error instanceof ToolError&&error.code==='INVALID_INPUT');
  for (const valid of [
    {ifAbsent:true},{ifSha256:sha256},{expectedLocalRevision},
    {path:'main.pjs',expectedSourceRevision:sha256},{path:'src/example',ifAbsent:true}
  ]) assert.equal(parseDevelopmentCall('write',{...start,...valid}).name,'write');
});

test('batch stops on structured child failure and preserves prior committed effects', async () => {
  const first = {tool:'write',args:{files:[{path:'scratch/first',encoding:'utf8',content:'first',ifAbsent:true}]}};
  const child = {tool:'page_refresh',args:{}};
  const tail = {tool:'write',args:{files:[{path:'scratch/tail',encoding:'utf8',content:'tail',ifAbsent:true}]}};
  for (const [receipt, expectedStatus, expectedEffect] of [
    [{status:'REJECTED'}, 'REJECTED', 'NONE'],
    [{status:'CANCELLED',effectState:'NONE'}, 'CANCELLED', 'NONE'],
    [{status:'UNKNOWN'}, 'UNKNOWN', 'UNKNOWN'],
    [{status:'PARTIAL'}, 'PARTIAL', 'PARTIAL'],
    [{status:'REJECTED',effectState:'POSSIBLE'}, 'UNKNOWN', 'UNKNOWN'],
    [{status:'CANCELLED',effectState:'VERIFIED'}, 'PARTIAL', 'PARTIAL'],
  ] as const) {
    for (const prior of [false,true]) {
      const f = await fixture('batch',{actions:prior ? [first,child,tail] : [child,tail]});
      f.context.envelope.permissions.push('PREVIEW_CONTROL');
      const ledger: Parameters<DevelopmentContext['recordStep']>[0][] = [];
      f.context.recordStep = async step => { ledger.push(structuredClone(step)); };
      let calls = 0;
      f.context.additional = async name => {
        assert.equal(name,'page_refresh');
        calls++;
        return receipt;
      };
      const result = await executeDevelopment(f.context) as {
        status:string; effectState:string; skipped:number;
        steps:Array<{status:string;effectState:string;result?:unknown}>;
      };
      assert.equal(calls,1);
      assert.equal(result.status,prior?'PARTIAL':expectedStatus);
      assert.equal(result.effectState,prior?'PARTIAL':expectedEffect);
      assert.equal(result.skipped,1);
      assert.equal(result.steps[prior?1:0]?.status,expectedStatus);
      assert.equal(result.steps[prior?1:0]?.effectState,expectedEffect);
      assert.deepEqual(result.steps[prior?1:0]?.result,receipt);
      assert.equal(result.steps.at(-1)?.status,'SKIPPED');
      assert.equal(ledger.at(-1)?.status,'SKIPPED');
      const view = await f.vfs.localView();
      assert.equal(view.files.some(file=>file.path==='scratch/tail'),false);
      assert.equal(view.files.some(file=>file.path==='scratch/first'),prior);
      assert.deepEqual(f.permits,prior?['source-publication']:[]);
    }
  }
});

test('PREVIEW-005 set_viewport_size defaults to 5s bound and failed batch exposes viewportRecovery without claiming reset', async () => {
  const {JSDOM}=await import('jsdom');
  const {DevelopmentPreview}=await import('../../apps/extension/src/development-preview.js');
  const dom=new JSDOM('<iframe id="outputIframeEl"></iframe>');
  const preview=new DevelopmentPreview({},dom.window.document,async()=> 'a'.repeat(64));
  try {
    const f=await fixture('set_viewport_size',{width:390,height:844});
    f.context.vfs.adapter.snapshot=async()=>({revision:'a'.repeat(64),files:{},dirty:false,saveState:'clean',identity:{generatorId:'generator',slug:'generator',draftId:''}});
    const scope={target:f.context.envelope.target,grantId:'grant',operationId:'operation',
      assertCurrent:()=>undefined,authorizePublication:async()=>{throw Error('Unexpected publication');}};
    let observedTimeout=0;
    preview.preview.call=async(_name,args)=>{
      observedTimeout=Number(args.timeoutMs);
      return {width:390,height:844,devicePixelRatio:2,scale:1,emulationActive:true,autoResetAfterIdleMs:45_000};
    };
    await preview.run('set_viewport_size',{width:390,height:844},f.context,scope);
    assert.ok(observedTimeout>0&&observedTimeout<=5_000,`expected default viewport timeout <= 5000ms, got ${observedTimeout}`);
  } finally { preview.dispose(); dom.window.close(); }

  const batch=await fixture('batch',{actions:[
    {tool:'set_viewport_size',args:{width:390,height:844}},
    {tool:'page_refresh',args:{}},
    {tool:'set_viewport_size',args:{reset:true}},
  ]});
  batch.context.envelope.permissions.push('PREVIEW_CONTROL');
  batch.context.recordStep=async()=>{};
  batch.context.additional=async(name)=>{
    if(name==='set_viewport_size') return {width:390,height:844,devicePixelRatio:2,scale:0.75,emulationActive:true,autoResetAfterIdleMs:45_000};
    return {status:'REJECTED',code:'NATIVE_CONFLICT'};
  };
  const result=await executeDevelopment(batch.context) as {
    status:string; skipped:number; steps:{status:string;result?:unknown}[];
    viewportRecovery?:{width:number;height:number;scale:number;emulationActive:boolean;resetExecuted:boolean;recoveryTool:string};
  };
  assert.equal(result.status,'PARTIAL');
  assert.equal(result.skipped,1);
  assert.equal(result.steps[0]?.status,'SUCCEEDED');
  assert.equal(result.steps[1]?.status,'REJECTED');
  assert.equal(result.steps[2]?.status,'SKIPPED');
  assert.deepEqual(result.viewportRecovery,{
    width:390,height:844,devicePixelRatio:2,scale:0.75,emulationActive:true,
    autoResetAfterIdleMs:45_000,resetExecuted:false,recoveryTool:'set_viewport_size',recoveryArgs:{reset:true},
  });
});
