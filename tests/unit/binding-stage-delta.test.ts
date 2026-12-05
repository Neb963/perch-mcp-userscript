import {test} from 'node:test';
import assert from 'node:assert/strict';
import {BindingStageAssemblies,planBindingStage,stageDeltaPages,validStageCommand,applyStageDeltas,type StageCommand} from '../../apps/extension/src/binding-stage-delta.js';
import type {FileRef,ObjectRoot,StagingRoot} from '../../apps/extension/src/binding-storage.js';
import {digest,utf8} from '../../apps/extension/src/native-types.js';

const file=(sha='a'):FileRef=>({sha256:sha.repeat(64),bytes:1,chunks:[{sha256:sha.repeat(64),bytes:1,epoch:7}]});
const make=(files:Record<string,FileRef>,previous?:ObjectRoot,stageId=crypto.randomUUID()):StagingRoot=>({
  objectName:'local',phase:'STAGING',root:{version:3,sourceHash:'a'.repeat(64),sourceBytes:1,
    fields:{version:1,files:null,generation:2},files,publication:{version:1,stageId,epoch:7},manifestDigest:'v1:'+'b'.repeat(64)},
  ...(previous?{previous,previousEpoch:7}:{})});
const large=Object.fromEntries(Array.from({length:1000},(_,i)=>[`scratch/file-${String(i).padStart(4,'0')}-${'a'.repeat(420)}.bin`,file()]));

test('REM-R31 volatile stage assembly is ordered bounded scoped and restart-safe',async()=>{
  const old=make(large).root;
  const stage=make({...large,[Object.keys(large)[500]!]:file('b')},old);
  const id=stage.root.publication!.stageId,plan=await planBindingStage(id,stage);
  const pages=stageDeltaPages(id,plan.deltas);
  const page=pages[0]! as Extract<StageCommand,{action:'append'}>;
  assert.deepEqual(plan.deltas,[{reuse:[0,500]},{file:[Object.keys(large)[500]!,file('b')]},{reuse:[501,499]}]);
  assert.equal(JSON.stringify(applyStageDeltas(old,plan.deltas)),JSON.stringify(stage.root.files));
  assert.equal(plan.begin.digest,await digest(JSON.stringify(stage)));
  assert.equal(plan.begin.previous!.digest,await digest(JSON.stringify(old)));
  assert.ok(utf8.encode(JSON.stringify([plan.begin,...pages])).length<4096);
  const a=new BindingStageAssemblies();
  a.begin(id,'original',plan.begin);
  assert.throws(()=>a.seal(id,'original',id),{code:'STALE_REVISION'});
  assert.throws(()=>a.append(id,'foreign',page),{code:'STALE_REVISION'});
  assert.throws(()=>a.append(id,'original',{...page,offset:1}),{code:'STALE_REVISION'});
  a.append(id,'original',page);
  assert.throws(()=>a.append(id,'original',page),{code:'STALE_REVISION'});
  assert.throws(()=>new BindingStageAssemblies().seal(id,'original',id),{code:'STALE_REVISION'});
  const completed=a.seal(id,'original',id);
  assert.throws(()=>a.seal(id,'original',id),{code:'STALE_REVISION'});
  completed.release();
  assert.throws(()=>applyStageDeltas(old,[{reuse:[0,1]},{reuse:[0,1]}]),{code:'INVALID_INPUT'});
  assert.throws(()=>applyStageDeltas(undefined,[{reuse:[0,1]}]),{code:'INVALID_INPUT'});
  assert.throws(()=>applyStageDeltas(old,[{file:['scratch/../bad',file()]}]),{code:'INVALID_INPUT'});
  assert.equal(validStageCommand({...page,deltas:[{reuse:[999,2]}]}),false);
  assert.equal(validStageCommand({...plan.begin,header:{...plan.begin.header,files:large}}),false);
});

test('REM-R31 initial large stage and reordered or removed files reconstruct exact metadata',async()=>{
  const s=make(large),id=s.root.publication!.stageId,plan=await planBindingStage(id,s),pages=stageDeltaPages(id,plan.deltas);
  assert.ok(pages.length>2);
  assert.ok(pages.every(page=>utf8.encode(JSON.stringify(page)).length<=192*1024&&validStageCommand(page)));
  const a=new BindingStageAssemblies();a.begin(id,'original',plan.begin);
  for(const page of pages){assert.equal(page.action,'append');if(page.action==='append')a.append(id,'original',page);}
  const sealed=a.seal(id,'original',id);
  assert.equal(JSON.stringify(applyStageDeltas(undefined,sealed.deltas)),JSON.stringify(large));
  sealed.release();
  const names=Object.keys(large),files={[names[999]!]:large[names[999]!]!,[names[1]!]:large[names[1]!]!,'scratch/new.bin':file('b')};
  const reordered=make(files,s.root),ordered=await planBindingStage(reordered.root.publication!.stageId,reordered);
  assert.equal(JSON.stringify(applyStageDeltas(s.root,ordered.deltas)),JSON.stringify(files));
  const empty=make({},s.root),emptyPlan=await planBindingStage(empty.root.publication!.stageId,empty);
  assert.equal(emptyPlan.begin.count,0);
  assert.deepEqual(stageDeltaPages(emptyPlan.begin.stageId,emptyPlan.deltas),[]);
  assert.equal(JSON.stringify(applyStageDeltas(s.root,emptyPlan.deltas)),'{}');
});

test('REM-R31 incomplete stages expire and sealed stages remain charged until durable settlement',async()=>{
  let now=0;
  const a=new BindingStageAssemblies(()=>now),s=[];
  for(let i=0;i<4;i++){const stage=make({}),id=stage.root.publication!.stageId,p=await planBindingStage(id,stage);a.begin(id,'original',p.begin);s.push({id,p});}
  const stage=make({}),id=stage.root.publication!.stageId,p=await planBindingStage(id,stage);
  assert.throws(()=>a.begin(id,'original',p.begin),{code:'LIMIT_EXCEEDED'});
  const sealed=s.map(x=>a.seal(x.id,'original',x.id));
  now=120001;
  assert.throws(()=>a.begin(id,'original',p.begin),{code:'LIMIT_EXCEEDED'});
  a.begin(id,'foreign',p.begin);
  sealed[0]!.release();
  const successor=make({}),sid=successor.root.publication!.stageId,sp=await planBindingStage(sid,successor);
  a.begin(sid,'original',sp.begin);
  now+=120_000;
  assert.throws(()=>a.seal(sid,'original',sid),{code:'STALE_REVISION'});
  for(const row of sealed)row.release();
});
