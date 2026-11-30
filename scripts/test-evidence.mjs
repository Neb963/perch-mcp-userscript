import {relative,resolve} from 'node:path';
import {sourceIdentity} from './conformance-source.mjs';
export default async function* evidence(source){
  const identity=sourceIdentity(),cases=[];
  let summary=null;
  for await(const event of source){
    const {type,data}=event;
    if(type==='test:summary'&&!data.file)summary=data;
    if(type!=='test:pass'&&type!=='test:fail')continue;
    // A suite or file wrapper is not an independently executed test case.
    if(data.details?.type!=='test')continue;
    if(typeof data.file!=='string'||typeof data.name!=='string')continue;
    const file=relative(process.cwd(),resolve(data.file)).replaceAll('\\','/');
    if(!file.startsWith('tests/'))continue;
    const status=data.skip?'SKIPPED':data.todo?'TODO':type==='test:pass'?'PASS':'FAIL';
    cases.push({file,name:data.name,status,nesting:data.nesting??0});
  }
  if(JSON.stringify(sourceIdentity())!==JSON.stringify(identity))throw new Error('Source changed during test execution');
  yield JSON.stringify({schemaVersion:2,...identity,nodeVersion:process.version,platform:process.platform,summary,cases},null,2)+'\n';
}
