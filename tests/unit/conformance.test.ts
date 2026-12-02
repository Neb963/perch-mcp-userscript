import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,mkdtempSync,mkdirSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {createHash} from 'node:crypto';
import {execFileSync,spawnSync} from 'node:child_process';
import {pathToFileURL} from 'node:url';
const read=(path:string)=>readFileSync(path,'utf8');
test('canonical product authority is explicit and agent workflow forbids uncertain replay',()=>{
  const spec=read('SPEC.md'),agent=read('knowledge/AGENT-INSTRUCTIONS.md');
  assert.match(spec,/sole normative/i);
  assert.match(read('AGENTS.md'),/SPEC.md is the sole normative/);
  assert.match(agent,/Do not follow stale Targets or silently choose the first Workspace/);
  assert.match(agent,/A new key is a new operation/);
  assert.match(agent,/Do not repeat uncertain effects/);
  assert.match(agent,/do not claim cross-segment atomicity/);
  assert.match(agent,/save_generator.*excluded from.*batch/);
  assert.match(read('docs/OPERATOR.md'),/No automatic merge, production deployment/);
});
test('conformance inventory validates stable case mappings but cannot qualify absent test evidence',()=>{
  assert.doesNotThrow(()=>execFileSync(process.execPath,['scripts/audit-conformance.mjs']));
  const strict=spawnSync(process.execPath,['scripts/audit-conformance.mjs','--strict'],{encoding:'utf8'});
  assert.notEqual(strict.status,0);
  const wrong=spawnSync(process.execPath,['scripts/audit-conformance.mjs'],{encoding:'utf8',env:{...process.env,PERCH_EXPECTED_COMMIT:'0'.repeat(40)}});
  assert.notEqual(wrong.status,0);
});

test('mandatory obligations fail closed independently of the registered test inventory',()=>{
  const root=mkdtempSync(join(tmpdir(),'perch-conformance-'));
  const script=resolve('scripts/audit-conformance.mjs'),cwd=join(root,'repo');
  const env={...process.env};delete env.PERCH_EXPECTED_COMMIT;
  const git=(...args:string[])=>execFileSync('git',args,{cwd,env,encoding:'utf8'}).trim();
  const put=(p:string,contents:string)=>writeFileSync(join(cwd,p),contents);
  const a={id:'TEST-001:first',clauses:['TEST-001'],tier:'Unit',file:'tests/unit/example.test.ts',name:'first'};
  const b={...a,id:'TEST-001:second',name:'second'};
  const results=[a,b].map(({file,name})=>({file,name,status:'PASS'}));
  const mapping=(cases:unknown[])=>{put('tests/conformance-cases.json',JSON.stringify({schemaVersion:1,cases}));git('add','.');git('commit','--allow-empty','-qm','fixture mapping');};
  const sha=(p:string)=>createHash('sha256').update(readFileSync(join(cwd,p))).digest('hex');
  const reportPath=join(root,'report.json'),evidencePath=join(root,'evidence.json'),manifestPath=join(root,'manifest.json');
  const inventory=pathToFileURL(resolve('scripts/qualification-inventory.mjs')).href;
  const hash=(value:string)=>createHash('sha256').update(value).digest('hex');
  const evidence=(cases:typeof results,overrides:Record<string,unknown>={})=>{
    const context=JSON.parse(execFileSync(process.execPath,['--input-type=module','-e',
      'import {qualificationContext} from '+JSON.stringify(inventory)+'; console.log(JSON.stringify(qualificationContext("offline")));',
    ],{cwd,env,encoding:'utf8'}));
    const runId=crypto.randomUUID();
    const discovered=cases.map(({file,name},i)=>{
      const parentId=null,line=i+1,column=1,ordinal=1;
      return {file,name,parentId,line,column,ordinal,id:hash(JSON.stringify([file,parentId,line,column,name,ordinal]))};
    });
    const raw=JSON.stringify({schemaVersion:3,runId,...context.source,
      summary:{success:true,counts:{tests:2,passed:2,failed:0,cancelled:0,skipped:0,todo:0}},
      cases:cases.map((row,i)=>({...row,id:discovered[i]!.id,parentId:null})),...overrides});
    writeFileSync(evidencePath,raw);
    writeFileSync(manifestPath,JSON.stringify({schemaVersion:1,runId,tier:'offline',context,discovered,exitCode:0,evidenceSha256:hash(raw)}));
  };
  const run=()=>spawnSync(process.execPath,[script,'--strict','--evidence',evidencePath,'--offline-run-manifest',manifestPath,'--out',reportPath],{cwd,env,encoding:'utf8'});
  const expectGap=(state:string)=>{const x=run();assert.notEqual(x.status,0,x.stdout);const report=JSON.parse(readFileSync(reportPath,'utf8'));assert.equal(report.offlineComplete,false);assert.ok(report.atomicResults[0].cases.some((c:{status:string})=>c.status===state));};
  try{
    mkdirSync(join(cwd,'tests/unit'),{recursive:true});mkdirSync(join(cwd,'tests/fixtures'),{recursive:true});
    git('init','-q');git('config','user.email','fixture@example.invalid');git('config','user.name','Conformance fixture');
    const metadata=read('SPEC.md').split('\n\n## Invariants (INV)')[0]!;
    put('SPEC.md',metadata+'\n\n## Fixture (TEST)\n\n**TEST-001 — Fixture.** [Unit]\n\n- **TEST-001.01** [Unit] Verify both branches. Cases: `TEST-001:first`, `TEST-001:second`.\n');
    put('tests/fixtures/mcp-wire-v2.json','{}');put(a.file,'// synthetic selector fixture\n');
    put('package.json','{}');put('package-lock.json','{}');
    mapping([a]);evidence([results[0]!]);expectGap('MISSING_CASE_DEFINITION');
    mapping([a,b]);evidence([results[0]!]);expectGap('MISSING_RESULT');
    evidence([results[0]!,{...results[1]!,status:'SKIPPED'}]);expectGap('SKIPPED');
    evidence([...results,results[1]!]);expectGap('AMBIGUOUS_RESULT');
    evidence(results);assert.equal(run().status,0);
    // A green filtered run can contain every mapped selector yet omit a
    // tracked regression file. Exact-head qualification requires both.
    put('tests/unit/extra.test.ts','// synthetic omitted regression file\n');
    git('add','.');git('commit','-qm','second test file');evidence(results);
    assert.notEqual(run().status,0);
    const missingFileReport=JSON.parse(readFileSync(reportPath,'utf8'));
    assert.deepEqual(missingFileReport.missingTestFiles,['tests/unit/extra.test.ts']);
    assert.equal(missingFileReport.atomicResults[0].status,'PASS');
    assert.equal(missingFileReport.offlineComplete,false);
    const extra={file:'tests/unit/extra.test.ts',name:'regression',status:'PASS'};
    evidence([...results,extra],{summary:{success:true,counts:{tests:3,passed:3,failed:0,cancelled:0,skipped:0,todo:0}}});
    assert.equal(run().status,0);
    git('rm','tests/unit/extra.test.ts');git('commit','-qm','restore single-file fixture');
    // A green subset must not establish a group with unatomized obligations.
    const originalSpec=readFileSync(join(cwd,'SPEC.md'),'utf8');
    for(const mixed of [
      originalSpec.replace('[Unit]\n','[Unit] An additional independent behavior.\n'),
      originalSpec+'\n| Trigger | Required outcome |\n|---|---|\n| failure | preserve data |\n',
    ]){
      put('SPEC.md',mixed);git('add','.');git('commit','-qm','mixed normative group');evidence(results);
      assert.notEqual(run().status,0);
      const report=JSON.parse(readFileSync(reportPath,'utf8'));
      assert.equal(report.atomicResults[0].status,'PASS');
      assert.equal(report.coverage[0].status,'UNREVIEWED_OBLIGATIONS');
    }
    for(const [invalid,expected] of [
      ['An unclassified requirement.\n'+originalSpec,/Unclassified or missing specification front matter/],
      [originalSpec.replace('<!-- perch-spec-grammar: 1 -->','<!-- perch-spec-grammar: 2 -->'),/Unclassified or missing specification front matter/],
      [originalSpec.replace('## Fixture (TEST)','## Fixture (TEST)\nUnmapped behavior.'),/Ungrouped normative text/],
      [originalSpec.replace('**TEST-001 — Fixture.**','**TEST-002 — Missing tier.**\n**TEST-001 — Fixture.**'),/Malformed clause header/],
      [originalSpec.replace('- **TEST-001.01**','**TEST-002 — Other.** [Unit]\n- **TEST-001.01**'),/Atomic requirement outside its clause/],
      [originalSpec.replace('[Unit]','[Unit, Unit]'),/Invalid clause tiers/],
    ] as const){
      put('SPEC.md',invalid);git('add','.');git('commit','-qm','invalid normative structure');evidence(results);
      assert.match(run().stderr,expected);
    }
    put('SPEC.md',originalSpec);git('add','.');git('commit','-qm','restore atomic fixture');evidence(results);
    assert.equal(run().status,0);
    // Deferral permits an external observation, not an undefined obligation.
    const planned={id:'EXT-001:real-browser',clauses:['EXT-001'],tier:'Browser',file:null,name:null,description:'Verify the packaged fixture.'};
    const externalSpec=originalSpec+'\n## Browser fixture (EXT)\n\n**EXT-001 — Browser fixture.** [Browser]\n\n- **EXT-001.01** [Browser] Verify real browser behavior. Cases: `EXT-001:real-browser`.\n';
    put('SPEC.md',externalSpec);mapping([a,b]);evidence(results);
    assert.notEqual(run().status,0);
    assert.equal(JSON.parse(readFileSync(reportPath,'utf8')).specificationComplete,false);
    mapping([a,b,planned]);evidence(results);
    assert.equal(run().status,0);
    let externalReport=JSON.parse(readFileSync(reportPath,'utf8'));
    assert.equal(externalReport.specificationComplete,true);
    assert.equal(externalReport.browserComplete,false);
    assert.equal(externalReport.coverage.find((x:{id:string})=>x.id==='EXT-001').status,'PENDING_BROWSER');
    put('SPEC.md',externalSpec+'\nAdditional browser-only behavior.\n');mapping([a,b,planned]);evidence(results);
    assert.notEqual(run().status,0);
    externalReport=JSON.parse(readFileSync(reportPath,'utf8'));
    assert.equal(externalReport.coverage.find((x:{id:string})=>x.id==='EXT-001').status,'UNREVIEWED_OBLIGATIONS');
    put('SPEC.md',originalSpec);mapping([a,b]);evidence(results);
    assert.equal(run().status,0);
    evidence(results,{sourceTree:'0'.repeat(40)});assert.match(run().stderr,/exact current source/);
    evidence(results);put(a.file,'// changed\n');assert.match(run().stderr,/clean source tree/);git('checkout','--',a.file);
    put('tests/unit/untracked.test.ts','// untracked\n');assert.match(run().stderr,/clean source tree/);rmSync(join(cwd,'tests/unit/untracked.test.ts'));
    mapping([a,{...b,name:a.name}]);evidence(results);assert.match(run().stderr,/Duplicate test selector/);
    mapping([a,b,{id:'TEST-001:extra',clauses:['TEST-001'],tier:'Unit',file:b.file,name:b.name,description:'Extra.'}]);evidence(results);assert.match(run().stderr,/Unreferenced case definition/);
    mapping([a,{...b,tier:'Integration'}]);evidence(results);assert.match(run().stderr,/Unknown clause\/tier/);
    const browserEvPath=join(root,'browser-evidence.json');
    mkdirSync(join(cwd,'tests/browser'),{recursive:true});
    put('SPEC.md',externalSpec);put('tests/browser/pkg.test.ts','// browser fixture\n');
    const bMapped={id:'EXT-001:real-browser',clauses:['EXT-001'],tier:'Browser',file:'tests/browser/pkg.test.ts',name:'packaged check'};
    mapping([a,b,planned]);assert.match(run().stderr,/Executable tier requires mapped test selector/);
    mapping([a,b,bMapped]);evidence(results);
    assert.equal(spawnSync(process.execPath,[script,'--strict','--require-browser','--evidence',evidencePath,'--out',reportPath],{cwd,env,encoding:'utf8'}).status,1);
    writeFileSync(browserEvPath,JSON.stringify({schemaVersion:2,sourceCommit:git('rev-parse','HEAD'),sourceTree:git('rev-parse','HEAD^{tree}'),specSha256:sha('SPEC.md'),wireFixtureSha256:sha('tests/fixtures/mcp-wire-v2.json'),mappingSha256:sha('tests/conformance-cases.json'),summary:{success:true,counts:{tests:1,passed:1,failed:0,cancelled:0,skipped:0,todo:0}},cases:[{file:'tests/browser/pkg.test.ts',name:'packaged check',status:'PASS'}]}));
    assert.equal(spawnSync(process.execPath,[script,'--strict','--require-browser','--evidence',evidencePath,'--offline-run-manifest',manifestPath,'--browser-evidence',browserEvPath,'--out',reportPath],{cwd,env,encoding:'utf8'}).status,1);
    assert.equal(JSON.parse(readFileSync(reportPath,'utf8')).browserComplete,false);
  }finally{rmSync(root,{recursive:true,force:true});}
});
