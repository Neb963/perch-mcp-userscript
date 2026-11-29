import {readFileSync,writeFileSync,mkdirSync,existsSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {dirname} from 'node:path';
const git=(...args)=>execFileSync('git',args,{encoding:'utf8'}).trim();
const sha=path=>createHash('sha256').update(readFileSync(path)).digest('hex');
const sourceCommit=git('rev-parse','HEAD'),sourceTree=git('rev-parse','HEAD^{tree}');
const specSha256=sha('SPEC.md'),wireFixtureSha256=sha('tests/fixtures/mcp-wire-v2.json');
if(process.env.PERCH_EXPECTED_COMMIT&&process.env.PERCH_EXPECTED_COMMIT!==sourceCommit)throw new Error('Wrong source checkout');
const clauses=new Map();
for(const m of readFileSync('SPEC.md','utf8').matchAll(/^\*\*([A-Z]+-\d+) —[^\n]*?\*\* \[([^\]]+)\]/gm)){
  if(clauses.has(m[1]))throw new Error('Duplicate clause '+m[1]);
  const tiers=m[2].split(',').map(x=>x.trim());
  if(!tiers.length||tiers.some(t=>!['Unit','Integration','Browser','Owner'].includes(t)))throw new Error('Invalid clause tiers '+m[1]);
  clauses.set(m[1],tiers);
}
if(!clauses.size)throw new Error('No SPEC clauses');
const definitions=JSON.parse(readFileSync('tests/conformance-cases.json','utf8'));
if(definitions.schemaVersion!==1||!Array.isArray(definitions.cases))throw new Error('Invalid case schema');
const identifiers=new Set(),selectors=new Set();
for(const c of definitions.cases){
  if(typeof c.id!=='string'||!/^([A-Z]+-\d+):[a-z0-9-]+$/.test(c.id)||identifiers.has(c.id))throw new Error('Invalid/duplicate case '+c.id);
  identifiers.add(c.id);
  if(!Array.isArray(c.clauses)||!c.clauses.length||!c.clauses.includes(c.id.split(':')[0]))throw new Error('Invalid case mapping '+c.id);
  for(const id of c.clauses)if(!clauses.get(id)?.includes(c.tier))throw new Error('Unknown clause/tier '+id+' '+c.tier+' in '+c.id);
  if(c.file===null&&c.name===null){if(!c.description)throw new Error('Missing planned case purpose '+c.id);continue;}
  if(typeof c.file!=='string'||!/^tests\/(unit|integration)\/[^/]+\.test\.ts$/.test(c.file)||!existsSync(c.file)||typeof c.name!=='string'||!c.name)throw new Error('Invalid case selector '+c.id);
  const key=c.file+'\0'+c.name;
  if(selectors.has(key))throw new Error('Duplicate test selector '+c.id);
  selectors.add(key);
}
function arg(name){const at=process.argv.indexOf(name);return at<0?null:process.argv[at+1];}
const evidencePath=arg('--evidence');let evidence=null;
if(evidencePath){
  evidence=JSON.parse(readFileSync(evidencePath,'utf8'));
  if(evidence.schemaVersion!==1||evidence.sourceCommit!==sourceCommit||evidence.sourceTree!==sourceTree||
     evidence.specSha256!==specSha256||evidence.wireFixtureSha256!==wireFixtureSha256||!Array.isArray(evidence.cases))
    throw new Error('Test evidence does not identify exact current source');
}
const outcomes=new Map();
for(const c of evidence?.cases??[]){
  if(!['PASS','FAIL','SKIPPED','TODO'].includes(c.status))throw new Error('Invalid test outcome');
  const key=c.file+'\0'+c.name;
  const seen=outcomes.get(key)??[];seen.push(c.status);outcomes.set(key,seen);
}
const results=definitions.cases.map(c=>{
  const seen=c.file?outcomes.get(c.file+'\0'+c.name):null;
  const status=c.file===null?'MISSING_CASE':!evidence?'NOT_RUN':!seen?'MISSING_RESULT':seen.length!==1?'AMBIGUOUS_RESULT':seen[0];
  return {id:c.id,clauses:c.clauses,tier:c.tier,status};
});
const coverage=[];
for(const [id,tiers] of clauses)for(const tier of tiers){
  const items=results.filter(c=>c.clauses.includes(id)&&c.tier===tier);
  const status=tier==='Owner'?'PENDING_OWNER':tier==='Browser'?'PENDING_BROWSER':!items.length?'MISSING_CASE':items.every(c=>c.status==='PASS')?'PASS_OBSERVED_CASES':'INCOMPLETE';
  coverage.push({id,tier,status,cases:items.map(c=>c.id)});
}
const offlineComplete=Boolean(evidence?.summary?.success)&&coverage.filter(x=>x.tier==='Unit'||x.tier==='Integration').every(x=>x.status==='PASS_OBSERVED_CASES');
const report={schemaVersion:1,sourceCommit,sourceTree,specSha256,wireFixtureSha256,
  nodeVersion:evidence?.nodeVersion??null,platform:evidence?.platform??null,testSummary:evidence?.summary??null,
  offlineComplete,ownerAccepted:false,coverage,results};
const out=arg('--out');
if(out){mkdirSync(dirname(out),{recursive:true});writeFileSync(out,JSON.stringify(report,null,2)+'\n');}
console.log(JSON.stringify({sourceCommit,sourceTree,clauses:clauses.size,cases:results.length,offlineComplete,unresolved:coverage.filter(c=>c.status!=='PASS_OBSERVED_CASES').length}));
if(process.argv.includes('--strict')&&!offlineComplete)process.exitCode=1;
