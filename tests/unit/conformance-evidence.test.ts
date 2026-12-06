import assert from 'node:assert/strict';
import test from 'node:test';
import {execFileSync,spawnSync} from 'node:child_process';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {createHash} from 'node:crypto';

test('conformance refuses incomplete or foreign evidence and requires every independently declared case',()=>{
  const root=mkdtempSync(join(tmpdir(),'perch-conformance-'));
  const auditor=resolve('scripts/audit-conformance.mjs');
  const env={...process.env};delete env.PERCH_EXPECTED_COMMIT;
  const git=(...args:string[])=>execFileSync('git',args,{cwd:root,encoding:'utf8',env}).trim();
  const put=(path:string,content:string)=>writeFileSync(join(root,path),content);
  try{
    mkdirSync(join(root,'tests/unit'),{recursive:true});
    mkdirSync(join(root,'tests/fixtures'),{recursive:true});
    const metadata=readFileSync('SPEC.md','utf8').split('\n\n## Invariants (INV)')[0]!;
    put('SPEC.md',metadata+'\n\n## Fixture (TEST)\n\n**TEST-001 — Fixture.** [Unit]\n\n- **TEST-001.01** [Unit] Both branches execute. Cases: `TEST-001:positive`, `TEST-001:negative`.\n');
    put('tests/fixtures/mcp-wire-v2.json','{}');
    put('tests/unit/fixture.test.ts','// independent fixture\n');
    put('tests/conformance-cases.json',JSON.stringify({schemaVersion:1,cases:[
      {id:'TEST-001:positive',clauses:['TEST-001'],tier:'Unit',file:'tests/unit/fixture.test.ts',name:'positive'},
      {id:'TEST-001:negative',clauses:['TEST-001'],tier:'Unit',file:'tests/unit/fixture.test.ts',name:'negative'}
    ]}));
    put('.gitignore','evidence.json\n');
    git('init','-q');git('add','.');git('-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','-qm','fixture');
    const sha=(p:string)=>createHash('sha256').update(readFileSync(join(root,p))).digest('hex');
    const outcome=(name:string,status='PASS')=>({file:'tests/unit/fixture.test.ts',name,status});
    const base={schemaVersion:2,sourceCommit:git('rev-parse','HEAD'),sourceTree:git('rev-parse','HEAD^{tree}'),
      specSha256:sha('SPEC.md'),wireFixtureSha256:sha('tests/fixtures/mcp-wire-v2.json'),mappingSha256:sha('tests/conformance-cases.json'),
      summary:{success:true,counts:{tests:2,passed:2,failed:0,cancelled:0,skipped:0,todo:0}},
      cases:[outcome('positive'),outcome('negative')]};
    const verify=(e:unknown)=>{put('evidence.json',JSON.stringify(e));return spawnSync(process.execPath,[auditor,'--strict','--evidence','evidence.json'],{cwd:root,env,encoding:'utf8'});};
    const historical=verify(base);
    assert.equal(historical.status,1,historical.stderr);
    assert.match(historical.stdout,/"evidenceConsistent":true/);
    assert.match(historical.stdout,/"offlineComplete":false/);
    assert.equal(verify({...base,cases:[outcome('positive')]}).status,1);
    assert.equal(verify({...base,cases:[outcome('positive'),outcome('positive')]}).status,1);
    assert.equal(verify({...base,cases:[outcome('positive'),outcome('negative','SKIPPED')]}).status,1);
    assert.equal(verify({...base,sourceTree:'0'.repeat(40)}).status,1);
    assert.equal(verify({...base,summary:{...base.summary,counts:{...base.summary.counts,tests:3,passed:3}}}).status,1);
    // Independently declared mandatory case missing from the mapping, not merely the evidence.
    const mapping=JSON.parse(readFileSync(join(root,'tests/conformance-cases.json'),'utf8'));
    mapping.cases.pop();put('tests/conformance-cases.json',JSON.stringify(mapping));git('add','.');git('-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','-qm','missing mandatory case');
    const missing=verify({...base,sourceCommit:git('rev-parse','HEAD'),sourceTree:git('rev-parse','HEAD^{tree}'),mappingSha256:sha('tests/conformance-cases.json')});
    assert.equal(missing.status,1,missing.stderr);assert.match(missing.stdout,/"offlineComplete":false/);
  }finally{rmSync(root,{recursive:true,force:true});}
});
