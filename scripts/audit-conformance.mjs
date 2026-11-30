import {readFileSync,writeFileSync,mkdirSync,existsSync} from 'node:fs';
import {dirname} from 'node:path';
import {execFileSync} from 'node:child_process';
import {sourceIdentity} from './conformance-source.mjs';
const identity=sourceIdentity(),{sourceCommit,sourceTree}=identity;
const trackedTests=new Set(execFileSync('git',['ls-files','-z','--','tests/unit','tests/integration'],{encoding:'utf8'}).split('\0').filter(path=>/^tests\/(unit|integration)\/[^/]+\.test\.ts$/.test(path)));
const spec=readFileSync('SPEC.md','utf8');
const clauses=new Map(),unstructured=new Set();
const header=/^\*\*([A-Z]+-\d+) —[^\n]*?\*\* \[([^\]]+)\]([^\n]*)$/gm;
const headers=[...spec.matchAll(header)];
for(const [index,m] of headers.entries()){
  if(clauses.has(m[1]))throw new Error('Duplicate clause '+m[1]);
  const tiers=m[2].split(',').map(x=>x.trim());
  if(!tiers.length||new Set(tiers).size!==tiers.length||tiers.some(t=>!['Unit','Integration','Browser','Owner'].includes(t)))throw new Error('Invalid clause tiers '+m[1]);
  clauses.set(m[1],tiers);
  // A migrated group has only atomic requirements; residual normative prose
  // or table rows cannot inherit a passing status from one mapped obligation.
  const body=spec.slice(m.index+m[0].length,headers[index+1]?.index??spec.length);
  if(m[3].trim()||body.split('\n').some(line=>line.trim()&&!/^## /.test(line)&&!/^\s*- \*\*[A-Z]+-\d+\.\d+\*\*/.test(line)))unstructured.add(m[1]);
}
if(!clauses.size)throw new Error('No SPEC clauses');
const obligations=new Map();
const groupHeader=/^\*\*([A-Z]+-\d+) —[^\n]*?\*\* \[([^\]]+)\]([^\n]*)$/;
let activeClause=null,domainStarted=false;
for(const line of spec.split('\n')){
  if(/^## /.test(line)){activeClause=null;domainStarted=true;continue;}
  const group=groupHeader.exec(line);
  if(group){activeClause=group[1];domainStarted=true;continue;}
  if(/^\s*\*\*[A-Z]+-\d+\b/.test(line))throw new Error('Malformed clause header '+line);
  if(!/^\s*-\s*\*\*[A-Z]+-\d+\./.test(line)){
    if(domainStarted&&!activeClause&&line.trim())throw new Error('Ungrouped normative text '+line);
    continue;
  }
  const m=/^- \*\*([A-Z]+-\d+\.\d+)\*\* \[(Unit|Integration|Browser|Owner)\] .+ Cases: (.+)\.$/.exec(line);
  if(!m||obligations.has(m[1]))throw new Error('Invalid/duplicate atomic requirement '+line);
  const [,id,tier,refs]=m,clause=id.split('.')[0];
  if(activeClause!==clause)throw new Error('Atomic requirement outside its clause '+id);
  if(!clauses.get(clause)?.includes(tier))throw new Error('Atomic requirement has invalid clause/tier '+id);
  const cases=refs.split(', ').map(x=>/^\x60([^\x60]+)\x60$/.exec(x)?.[1]);
  if(!cases.length||new Set(cases).size!==cases.length||cases.some(c=>!c||!/^[A-Z]+-\d+:[a-z0-9-]+$/.test(c)))throw new Error('Invalid mandatory case list '+id);
  obligations.set(id,{id,clause,tier,cases});
}
const definitions=JSON.parse(readFileSync('tests/conformance-cases.json','utf8'));
if(definitions.schemaVersion!==1||!Array.isArray(definitions.cases))throw new Error('Invalid case schema');
const identifiers=new Map(),selectors=new Set();
for(const c of definitions.cases){
  if(typeof c.id!=='string'||!/^([A-Z]+-\d+):[a-z0-9-]+$/.test(c.id)||identifiers.has(c.id))throw new Error('Invalid/duplicate case '+c.id);
  identifiers.set(c.id,c);
  if(!Array.isArray(c.clauses)||!c.clauses.length||new Set(c.clauses).size!==c.clauses.length||!c.clauses.includes(c.id.split(':')[0]))throw new Error('Invalid case mapping '+c.id);
  for(const id of c.clauses)if(!clauses.get(id)?.includes(c.tier))throw new Error('Unknown clause/tier '+id+' '+c.tier+' in '+c.id);
  if(c.file===null&&c.name===null){if(!c.description)throw new Error('Missing planned case purpose '+c.id);continue;}
  const expectedDir=c.tier==='Unit'?'unit':c.tier==='Integration'?'integration':null;
  if(!expectedDir||typeof c.file!=='string'||!new RegExp('^tests/'+expectedDir+'/[^/]+\\.test\\.ts$').test(c.file)||!existsSync(c.file)||!trackedTests.has(c.file)||typeof c.name!=='string'||!c.name.trim())throw new Error('Invalid case selector/tier '+c.id);
  const key=c.file+'\0'+c.name;
  if(selectors.has(key))throw new Error('Duplicate test selector '+c.id);
  selectors.add(key);
}
for(const o of obligations.values())for(const id of o.cases){
  const c=identifiers.get(id);
  if(c&&(c.tier!==o.tier||!c.clauses.includes(o.clause)))throw new Error('Wrong mandatory case mapping '+o.id+' -> '+id);
}
function arg(name){const at=process.argv.indexOf(name);return at<0?null:process.argv[at+1];}
const evidencePath=arg('--evidence');let evidence=null;
if(evidencePath){
  evidence=JSON.parse(readFileSync(evidencePath,'utf8'));
  if(evidence.schemaVersion!==2||Object.entries(identity).some(([k,v])=>evidence[k]!==v)||!Array.isArray(evidence.cases))
    throw new Error('Test evidence does not identify exact current source');
}
const outcomes=new Map(),observedTestFiles=new Set();
for(const c of evidence?.cases??[]){
  if(typeof c.file!=='string'||!trackedTests.has(c.file)||typeof c.name!=='string'||!c.name||!['PASS','FAIL','SKIPPED','TODO'].includes(c.status))throw new Error('Invalid test outcome');
  observedTestFiles.add(c.file);
  const key=c.file+'\0'+c.name;
  const seen=outcomes.get(key)??[];seen.push(c.status);outcomes.set(key,seen);
}
const results=definitions.cases.map(c=>{
  const seen=c.file?outcomes.get(c.file+'\0'+c.name):null;
  const external=c.tier==='Owner'?'PENDING_OWNER':c.tier==='Browser'?'PENDING_BROWSER':null;
  const status=c.file===null?(external??'MISSING_CASE'):!evidence?'NOT_RUN':!seen?'MISSING_RESULT':seen.length!==1?'AMBIGUOUS_RESULT':seen[0];
  return {id:c.id,clauses:c.clauses,tier:c.tier,status};
});
const byId=new Map(results.map(c=>[c.id,c]));
const atomicResults=[...obligations.values()].map(o=>{
  const cases=o.cases.map(id=>({id,status:byId.get(id)?.status??'MISSING_CASE_DEFINITION'}));
  const external=o.tier==='Owner'?'PENDING_OWNER':o.tier==='Browser'?'PENDING_BROWSER':null;
  const status=cases.every(c=>c.status===(external??'PASS'))?(external??'PASS'):'INCOMPLETE';
  return {...o,status,cases};
});
const coverage=[];
for(const [id,tiers] of clauses)for(const tier of tiers){
  const mapped=results.filter(c=>c.clauses.includes(id)&&c.tier===tier);
  const atomic=atomicResults.filter(o=>o.clause===id&&o.tier===tier);
  const expected=tier==='Owner'?'PENDING_OWNER':tier==='Browser'?'PENDING_BROWSER':'PASS';
  const status=(!atomic.length||unstructured.has(id))?'UNREVIEWED_OBLIGATIONS':
    atomic.every(o=>o.status===expected)&&mapped.every(c=>c.status===expected)?expected:'INCOMPLETE';
  coverage.push({id,tier,status,obligations:atomic.map(o=>o.id),cases:mapped.map(c=>c.id)});
}
const missingTestFiles=[...trackedTests].filter(path=>!observedTestFiles.has(path)).sort();
const counts=evidence?.summary?.counts;
// Count concrete test outcomes, not suite wrappers or an asserted runner summary.
const outcomeCounts={PASS:0,FAIL:0,SKIPPED:0,TODO:0};
for(const c of evidence?.cases??[])outcomeCounts[c.status]++;
const evidenceConsistent=!!counts&&evidence.cases.length===counts.tests&&
  outcomeCounts.PASS===counts.passed&&outcomeCounts.SKIPPED===counts.skipped&&
  outcomeCounts.TODO===counts.todo&&outcomeCounts.FAIL===counts.failed+counts.cancelled;
const runnerComplete=missingTestFiles.length===0&&evidenceConsistent&&evidence?.summary?.success===true&&Number.isSafeInteger(counts?.tests)&&counts.tests>0&&
  counts.passed===counts.tests&&['failed','cancelled','skipped','todo'].every(k=>counts[k]===0);
// A deferred external observation is legitimate only after the obligation and
// its mandatory case definitions exist. Unreviewed or missing external cases
// must not disappear behind a generic PENDING tier.
const specificationComplete=coverage.every(x=>x.status!=='UNREVIEWED_OBLIGATIONS')&&
  atomicResults.every(o=>o.cases.every(c=>c.status!=='MISSING_CASE_DEFINITION'));
const offlineComplete=runnerComplete&&specificationComplete&&
  coverage.every(x=>['PASS','PENDING_BROWSER','PENDING_OWNER'].includes(x.status));
const report={schemaVersion:2,...identity,nodeVersion:evidence?.nodeVersion??null,platform:evidence?.platform??null,testSummary:evidence?.summary??null,
  offlineComplete,specificationComplete,evidenceConsistent,missingTestFiles,browserComplete:false,ownerAccepted:false,coverage,atomicResults,results};
const out=arg('--out');
if(out){mkdirSync(dirname(out),{recursive:true});writeFileSync(out,JSON.stringify(report,null,2)+'\n');}
console.log(JSON.stringify({sourceCommit,sourceTree,clauses:clauses.size,obligations:obligations.size,cases:results.length,evidenceConsistent,missingTestFiles:missingTestFiles.length,specificationComplete,offlineComplete,unresolved:coverage.filter(c=>c.status!=='PASS').length}));
if(process.argv.includes('--strict')&&!offlineComplete)process.exitCode=1;
