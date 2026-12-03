import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {test} from 'node:test';
import {canonicalOperationJson} from '../../packages/contracts/src/canonical-operation.js';
import {deriveEffectPlan,effectPlanBoundary,effectPlanSteps,filePublicationTool} from '../../packages/contracts/src/effect-plan.js';
import {stagedPublicationPayload,type SegmentAction} from '../../packages/contracts/src/operations-v2.js';

const target='w2.working.3.8';
const fingerprint=(value:unknown)=>'v2:'+createHash('sha256').update(canonicalOperationJson(value)).digest('hex');

test('REM-R07 admitted plans isolate preview, capture, network and staged destinations by action',()=>{
  const permissions=['PREVIEW_CONTROL','CAPTURE_PREVIEW','PREVIEW_EXECUTE','FETCH_PUBLIC','READ_SOURCE','WRITE_SOURCE','COMPUTE'];
  const plan=deriveEffectPlan({tool:'batch',target,epoch:6,permissions,args:{actions:[
    {tool:'write',args:{files:[{path:'scratch/one.txt',content:'text',encoding:'utf8',ifAbsent:true}]}},
    {tool:'rename',args:{base:'previous',moves:[{from:'scratch/one.txt',to:'scratch/two.txt',destination:'absent'}]}},
    {tool:'capture_page_image',args:{}},
    {tool:'page_eval',args:{js:'return "fixture";',resultPath:'scratch/eval.txt'}},
    {tool:'fetch_url',args:{requests:[{url:'https://synthetic.example/source',path:'scratch/input.txt',ifAbsent:true}]}},
    {tool:'execute_js',args:{js:'return 1;',access:{read:['scratch/input.txt']}}},
  ]}},fingerprint);
  assert.deepEqual(plan.actions.map(({index,publicationGroup,segments})=>({index,publicationGroup,segments})),[
    {index:0,publicationGroup:0,segments:[{kind:'source-publication',invocations:1,paths:['scratch/one.txt']}]},
    {index:1,publicationGroup:0,segments:[{kind:'source-publication',invocations:1,paths:['scratch/one.txt','scratch/two.txt']}]},
    {index:2,publicationGroup:undefined,segments:[{kind:'capture',invocations:2}]},
    {index:3,publicationGroup:undefined,segments:[{kind:'preview-effect',invocations:1},{kind:'source-publication',invocations:1,paths:['scratch/eval.txt']}]},
    {index:4,publicationGroup:undefined,segments:[{kind:'public-get',invocations:1,endpointDigests:[fingerprint('https://synthetic.example/source')]},
      {kind:'source-publication',invocations:1,paths:['scratch/input.txt']}]},
    {index:5,publicationGroup:undefined,segments:[{kind:'read-view',invocations:1,paths:['scratch/input.txt']}]},
  ]);
  assert.equal(JSON.stringify(plan).includes('synthetic.example'),false);
});

test('REM-R07 no ordinary effects are planned for pure compute or recovery-only transfers',()=>{
  const pure=deriveEffectPlan({tool:'execute_js',target,epoch:6,permissions:['COMPUTE'],args:{js:'return 1;',access:{}}},fingerprint);
  assert.deepEqual(pure.actions[0]?.segments,[]);
  const transfer={tool:'write',target,epoch:6,permissions:['READ_SOURCE','WRITE_SOURCE'],
    args:{mode:'commit',transferId:'f104cd4a-ed7f-4f77-bdd7-b15539f4ca0b'}};
  const ordinary=deriveEffectPlan(transfer,fingerprint);
  assert.deepEqual(ordinary.actions[0]?.segments,[{kind:'source-publication',invocations:1,transferId:transfer.args.transferId}]);
  assert.deepEqual(deriveEffectPlan({...transfer,recoveryOnly:true},fingerprint).actions[0]?.segments,[]);
  assert.throws(()=>deriveEffectPlan({...transfer,permissions:['READ_SOURCE']},fingerprint),{code:'SCOPE_DENIED'});
});

test('REM-R07 permits hash literal network and Save arguments without storing their bodies in the boundary',()=>{
  const wireDigest=(value:string)=>createHash('sha256').update(value).digest('hex');
  const requests=[{method:'POST',url:'https://synthetic.example',path:'scratch/post.txt',body:'synthetic body',ifAbsent:true}];
  const generators=[{slug:'synthetic',paths:['main.pjs']}];
  const intendedSourceRevision='a'.repeat(64),expectedSavedRevision='b'.repeat(64);
  const cases=[
    {tool:'fetch_url',args:{requests},permissions:['FETCH_PUBLIC','FETCH_POST','WRITE_SOURCE'],kind:'public-post',payload:requests},
    {tool:'fetch_generator',args:{generators},permissions:['FETCH_PUBLIC','WRITE_SOURCE'],kind:'public-get',payload:generators},
    {tool:'save_generator',args:{intendedSourceRevision,expectedSavedRevision},permissions:['READ_SOURCE','SAVE'],
      kind:'save',payload:[target,intendedSourceRevision,expectedSavedRevision]},
  ];
  for(const {tool,args,permissions,kind,payload} of cases){
    const plan=deriveEffectPlan({tool,args,target,epoch:6,permissions},fingerprint,wireDigest);
    const boundary=effectPlanBoundary(plan);
    assert.deepEqual(boundary.intents,[{actionIndex:0,kind,digest:wireDigest(JSON.stringify(payload))}]);
    assert.equal(JSON.stringify(boundary).includes('synthetic'),false);
  }
});

test('REM-R07 preview intent binds the selected code and result path only on a supporting peer',()=>{
  const wireDigest=(value:string)=>createHash('sha256').update(value).digest('hex');
  const args={js:'return "synthetic preview";',resultPath:'scratch/example.txt',requireFresh:true};
  const make=(input:Record<string,unknown>)=>deriveEffectPlan({tool:'page_eval',target,epoch:6,
    permissions:['PREVIEW_EXECUTE','WRITE_SOURCE'],args:input},fingerprint,wireDigest);
  const plan=make(args);
  const older=effectPlanSteps(plan),current=effectPlanSteps(plan,{previewIntentVersion:1});
  assert.equal(older[0]?.previewIntentDigest,undefined);
  const expected=wireDigest(JSON.stringify(['preview-intent-v1',target,null,'page_eval',{
    js:args.js,requireFresh:true,resultPath:args.resultPath,
  }]));
  assert.equal(current[0]?.previewIntentDigest,expected);
  assert.equal(current[1]?.previewIntentDigest,undefined);
  assert.notEqual(effectPlanSteps(make({...args,js:'return "different synthetic preview";'}),{previewIntentVersion:1})[0]?.previewIntentDigest,expected);
  assert.notEqual(effectPlanSteps(make({...args,resultPath:'scratch/other.txt'}),{previewIntentVersion:1})[0]?.previewIntentDigest,expected);
  assert.equal(JSON.stringify(current).includes('synthetic preview'),false);
});

test('REM-R07 grouped file publication preserves the final byte identity and the admitted transfer handle',()=>{
  const hash=(value:string|Uint8Array)=>createHash('sha256').update(value).digest('hex');
  const permissions=['READ_SOURCE','WRITE_SOURCE'],expectedLocalRevision='0:'+'a'.repeat(64);
  const old='scratch/first.txt',current='scratch/second.txt';
  const args={actions:[{tool:'write',args:{files:[{path:old,encoding:'base64',content:'AQID',ifAbsent:true}]}},
    {tool:'rename',args:{base:'previous',moves:[{from:old,to:current,destination:'absent'}]}}]};
  const plan=deriveEffectPlan({tool:'batch',args,target,epoch:6,permissions},fingerprint,hash,hash);
  const byteHash=hash(Uint8Array.of(1,2,3));
  assert.equal(effectPlanSteps(plan)[0]?.filePublication,undefined);
  assert.equal(effectPlanSteps(plan,{filePublicationVersion:1})[0]?.filePublication,true);
  assert.equal(filePublicationTool(plan,{index:0,filePublication:{expectedLocalRevision,writes:[[current,byteHash]]}}),'batch');
  assert.equal(filePublicationTool(plan,{index:0,filePublication:{expectedLocalRevision,writes:[[current,'f'.repeat(64)]]}}),undefined);
  assert.equal(filePublicationTool(plan,{index:0,filePublication:{expectedLocalRevision,writes:[[old,byteHash]]}}),undefined);
  assert.equal(filePublicationTool(plan,{index:0,filePublication:{expectedLocalRevision,writes:[[current,byteHash],[current,byteHash]]}}),undefined);
  assert.equal(filePublicationTool(plan,{index:1,filePublication:{expectedLocalRevision,writes:[[current,byteHash]]}}),undefined);
  const removed='scratch/existing.txt';
  const withDelete=deriveEffectPlan({tool:'batch',args:{actions:[...args.actions,
    {tool:'delete',args:{paths:[{path:removed,ifSha256:'c'.repeat(64)}]}}]},target,epoch:6,permissions},fingerprint,hash,hash);
  assert.equal(filePublicationTool(withDelete,{index:0,filePublication:{expectedLocalRevision,writes:[[current,byteHash]]}}),undefined);
  assert.equal(filePublicationTool(withDelete,{index:0,filePublication:{expectedLocalRevision,writes:[[current,byteHash],[removed,null]]}}),'batch');
  const transferId=crypto.randomUUID();
  const transfer=deriveEffectPlan({tool:'write',target,epoch:6,permissions,args:{mode:'commit',transferId}},fingerprint,hash,hash);
  assert.equal(filePublicationTool(transfer,{index:0,filePublication:{expectedLocalRevision,writes:[[current,byteHash]],transferId}}),'write');
  assert.equal(filePublicationTool(transfer,{index:0,filePublication:{expectedLocalRevision,writes:[[current,byteHash]],transferId:crypto.randomUUID()}}),undefined);
  assert.equal(filePublicationTool(transfer,{index:0,filePublication:{expectedLocalRevision,writes:[[current,null]],transferId}}),undefined);
  const action:SegmentAction={index:0,filePublication:{expectedLocalRevision,expectedSourceRevision:undefined,
    transferId:undefined,writes:[[current,byteHash]]}};
  const scope={planDigest:'v2:'+'a'.repeat(64),target,operationId:crypto.randomUUID()};
  const segment={kind:'source-publication' as const,sequence:0,digest:'b'.repeat(64)};
  const serialized=JSON.parse(JSON.stringify(action)) as SegmentAction;
  const seal=(proof:SegmentAction)=>hash(canonicalOperationJson(stagedPublicationPayload(scope,segment,proof)));
  assert.equal(seal(action),seal(serialized));
});
