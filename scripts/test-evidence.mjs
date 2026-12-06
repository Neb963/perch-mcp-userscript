import {relative,resolve} from 'node:path';
import {sourceIdentity} from './conformance-source.mjs';
import {testId} from './qualification-inventory.mjs';

export default async function* evidence(source){
  const identity=sourceIdentity(),cases=[],discovered=[];
  const runId=process.env.PERCH_QUALIFICATION_RUN_ID;
  const queued=new Map(), emitted=new Map(), stacks=new Map(), ordinals=new Map();
  let summary=null;
  for await(const {type,data} of source){
    if(type==='test:summary'&&!data.file)summary=data;
    if(typeof data.file!=='string'||typeof data.name!=='string')continue;
    const file=relative(process.cwd(),resolve(data.file)).replaceAll('\\','/');
    if(!file.startsWith('tests/') || ((data.name === data.file || data.name === file) &&
       data.nesting === 0 && data.line === 1 && data.column === 1))continue;
    const nesting=data.nesting??0;
    const name=data.name, line=data.line, column=data.column;
    const key=JSON.stringify([file,nesting,name,line,column]);
    if(runId && type==='test:enqueue' && data.type==='test'){
      queued.set(key,(queued.get(key)??0)+1);
    }
    if(runId && type==='test:start'){
      let stack=stacks.get(file);
      if(!stack)stacks.set(file,stack=[]);
      stack.length=nesting;
      const parentId=nesting===0?null:stack[nesting-1]?.id;
      if(parentId===undefined)throw Error('Unmatched parent in qualification runner stream');
      const parentKey=JSON.stringify([parentId,key]);
      const ordinal=(ordinals.get(parentKey)??0)+1;
      ordinals.set(parentKey,ordinal);
      const row={file,name,line,column,ordinal,parentId};
      stack.push({...row,id:testId(row)});
    }
    if(type!=='test:pass'&&type!=='test:fail')continue;
    if(data.details?.type!=='test')continue;
    const status=data.skip?'SKIPPED':data.todo?'TODO':type==='test:pass'?'PASS':'FAIL';
    if(!runId){cases.push({file,name,status,nesting});continue;}
    const row=stacks.get(file)?.[nesting];
    if(!row||row.name!==name||row.line!==line||row.column!==column)throw Error('Unmatched completion in qualification runner stream');
    emitted.set(key,(emitted.get(key)??0)+1);
    discovered.push(row);
    cases.push({file,name,status,nesting,id:row.id,parentId:row.parentId});
  }
  if(runId&&(emitted.size!==queued.size||[...queued].some(([key,count])=>emitted.get(key)!==count)))
    throw Error('Discovered and terminal test inventories differ');
  if(JSON.stringify(sourceIdentity())!==JSON.stringify(identity))throw Error('Source changed during test execution');
  yield JSON.stringify({schemaVersion:runId?3:2,...identity,nodeVersion:process.version,platform:process.platform,summary,cases,
    ...(runId?{runId,discovered}:{})},null,2)+'\n';
}
