import {execFileSync} from 'node:child_process';
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {relative,resolve} from 'node:path';
const git=(...args)=>execFileSync('git',args,{encoding:'utf8'}).trim();
const sha=path=>createHash('sha256').update(readFileSync(path)).digest('hex');
export default async function* evidence(source){
  const cases=[];
  let summary=null;
  for await(const event of source){
    const {type,data}=event;
    if(type==='test:summary'&&!data.file)summary=data;
    if(type!=='test:pass'&&type!=='test:fail')continue;
    if(typeof data.file!=='string'||typeof data.name!=='string')continue;
    const file=relative(process.cwd(),resolve(data.file)).replaceAll('\\','/');
    if(!file.startsWith('tests/'))continue;
    const status=data.skip?'SKIPPED':data.todo?'TODO':type==='test:pass'?'PASS':'FAIL';
    cases.push({file,name:data.name,status,nesting:data.nesting??0});
  }
  yield JSON.stringify({schemaVersion:1,sourceCommit:git('rev-parse','HEAD'),sourceTree:git('rev-parse','HEAD^{tree}'),
    specSha256:sha('SPEC.md'),wireFixtureSha256:sha('tests/fixtures/mcp-wire-v2.json'),
    nodeVersion:process.version,platform:process.platform,summary,cases},null,2)+'\n';
}
