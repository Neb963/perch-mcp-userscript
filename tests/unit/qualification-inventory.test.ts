import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { browserWorkerOptions } from '../fixtures/browser-worker-package.js';

test('REM-R69 strict auditor binds an unfiltered nested test inventory to the exact launcher run', () => {
  const temp = mkdtempSync(join(tmpdir(), 'perch-inventory-'));
  const repo = join(temp, 'fixture');
  const scripts = resolve('scripts');
  const metadata = readFileSync('SPEC.md', 'utf8').split('\n\n## Invariants (INV)')[0]!;
  const evidencePath = join(temp, 'evidence.json');
  const manifestPath = join(temp, 'manifest.json');
  const secondPath = join(temp, 'other-manifest.json');
  const env = {...process.env};
  delete env.PERCH_EXPECTED_COMMIT;
  const exec = (cmd: string, ...args: string[]) => spawnSync(cmd, args, {cwd:repo, env, encoding:'utf8'});
  const git = (...args: string[]) => {
    const result = exec('git', ...args);
    assert.equal(result.status, 0, result.stderr);
  };
  const write = (path:string, value:string) => writeFileSync(join(repo, path), value);
  const launcher = (...paths:string[]) => exec(process.execPath, join(scripts, 'run-test-qualification.mjs'), 'offline', ...paths);
  const audit = (manifest = manifestPath) => exec(process.execPath, join(scripts, 'audit-conformance.mjs'), '--strict',
    '--evidence', evidencePath, '--offline-run-manifest', manifest);
  const file = 'tests/unit/fixture.test.ts';
  try {
    mkdirSync(join(repo, 'tests/unit'), {recursive:true});
    mkdirSync(join(repo, 'tests/fixtures'));
    symlinkSync(scripts, join(repo, 'scripts'), 'dir');
    symlinkSync(resolve('node_modules'), join(repo, 'node_modules'), 'dir');
    git('init','-q');
    git('config','user.email','fixture@example.invalid');
    git('config','user.name','Qualification fixture');
    write('.gitignore', '/node_modules\n');
    write('package.json', '{"type":"module"}');
    write('package-lock.json', '{}');
    write('tests/fixtures/mcp-wire-v2.json','{}');
    write('SPEC.md', metadata + '\n\n## Fixture (TEST)\n\n**TEST-001 — Two independent controls.** [Unit]\n' +
      '- **TEST-001.01** [Unit] Verify the first control and its inverse. Cases: `TEST-001:first`, `TEST-001:second`.\n');
    write('tests/conformance-cases.json', JSON.stringify({schemaVersion:1, cases:['first','second'].map(name=>({
      id:'TEST-001:'+name, clauses:['TEST-001'], tier:'Unit', file, name,
    }))}));
    write(file, `import {test} from 'node:test';
      const nested = (parent) => parent.test('same child name', () => {});
      test('first', nested);
      test('second', nested);
      test('unmapped outcome', () => {});
    `);
    git('add','.');
    git('commit','-qm','Create qualification fixture');
    const run = launcher(evidencePath, manifestPath);
    assert.equal(run.status, 0, run.stderr);
    assert.equal(audit().status, 0);
    const original = readFileSync(evidencePath,'utf8');
    const manifest = JSON.parse(readFileSync(manifestPath,'utf8'));
    const nested = manifest.discovered.filter((row:{name:string})=>row.name==='same child name');
    assert.equal(nested.length, 2);
    assert.notEqual(nested[0].parentId, nested[1].parentId);
    assert.notEqual(nested[0].id, nested[1].id);

    const amend = (change:(data:ReturnType<typeof JSON.parse>)=>void) => {
      const data=JSON.parse(original);
      change(data);
      const raw=JSON.stringify(data);
      writeFileSync(evidencePath,raw);
      // Even a replacement digest cannot bless a lost/duplicated independently
      // discovered test, so this fixture also exercises the inventory comparison.
      writeFileSync(manifestPath,JSON.stringify({...manifest,
        evidenceSha256:createHash('sha256').update(raw).digest('hex')}));
      assert.notEqual(audit().status,0);
    };
    amend(data=>{
      data.cases=data.cases.filter((row:{name:string})=>row.name!=='unmapped outcome');
      data.summary.counts.tests--;
      data.summary.counts.passed--;
    });
    amend(data=>{
      const children=data.cases.filter((row:{name:string})=>row.name==='same child name');
      Object.assign(children[1],children[0]);
    });
    writeFileSync(evidencePath,original);
    writeFileSync(manifestPath,JSON.stringify(manifest));
    assert.notEqual(launcher(join(temp,'unused.json'),secondPath,'--test-name-pattern=first').status,0);
    assert.equal(launcher(join(temp,'other-evidence.json'),secondPath).status,0);
    assert.notEqual(audit(secondPath).status,0);
    assert.equal(audit().status,0);

    mkdirSync(join(repo,'tests/browser'));
    write('tests/browser/fixture.test.ts','');
    git('add','tests/browser/fixture.test.ts');
    git('commit','-qm','Track the Browser fixture');
    write('.git/info/exclude','/dist\n');
    mkdirSync(join(repo,'dist'));
    const binary=join(temp,'firefox-devedition');
    writeFileSync(binary,'#!/bin/sh\nprintf "Synthetic Firefox version for inventory test\\n"\n',{mode:0o700});
    env.PATH=temp+':'+env.PATH;
    const artifacts=['perch-mcp-cloudflare.zip','perch-agent-knowledge.zip','perch-mcp-firefox.xpi'];
    const sha=(bytes:string)=>createHash('sha256').update(bytes).digest('hex');
    const initial=Object.fromEntries(artifacts.map(file=>[file,'original '+file]));
    for(const file of artifacts)write('dist/'+file,initial[file]!);
    const revision=(ref:string)=>exec('git','rev-parse',ref).stdout.trim();
    const release={sourceDirty:false,sourceCommit:revision('HEAD'),sourceTree:revision('HEAD^{tree}'),
      artifacts:artifacts.map(path=>({path,bytes:Buffer.byteLength(initial[path]!),sha256:sha(initial[path]!)}))};
    write('dist/RELEASE.json',JSON.stringify(release));
    const module=pathToFileURL(join(scripts,'qualification-inventory.mjs')).href;
    const context=()=>exec(process.execPath,'--input-type=module','--eval',
      `import { qualificationContext } from ${JSON.stringify(module)}; console.log(JSON.stringify(qualificationContext('browser')));`);
    const accepted=context();
    assert.equal(accepted.status,0,accepted.stderr);
    const retained=JSON.parse(accepted.stdout).artifactDigests;
    for(const file of artifacts){
      write('dist/'+file,initial[file]!.replace('original','modified'));
      const swapped=context();
      assert.notEqual(swapped.status,0,'The qualification context accepted a different '+file);
      assert.ok(swapped.stderr.includes(file),swapped.stderr);
      assert.equal(retained['dist/'+file],sha(initial[file]!));
      write('dist/'+file,initial[file]!);
    }
  } finally {
    rmSync(temp,{recursive:true,force:true});
  }
});

test('REM-R74 Firefox uses the packaged Worker configuration with only fixed offline substitutions',()=>{
  const config={main:'worker.mjs',compatibility_date:'2026-07-30',compatibility_flags:['nodejs_compat'],
    durable_objects:{bindings:[{name:'REGISTRY',class_name:'Registry'},{name:'WORKSPACES',class_name:'Workspace'}]},
    migrations:[{tag:'v1',new_sqlite_classes:['Registry','Workspace']}],kv_namespaces:[{binding:'OAUTH_KV'}],
    vars:{CANONICAL_STORAGE_MODE:'prepare',PROVIDER_WRITES_ENABLED:'false',ISSUER_URL:'https://fixture.invalid'}};
  const substitutions={BOOTSTRAP_SECRET:'synthetic-bootstrap',RECOVERY_SECRET:'synthetic-recovery',
    ISSUER_URL:'https://capacity.test',CANONICAL_STORAGE_MODE:'native',PROVIDER_WRITES_ENABLED:'true'};
  const options=browserWorkerOptions(config,substitutions);
  assert.equal(options.compatibilityDate,'2026-07-30');
  assert.deepEqual(options.compatibilityFlags,['nodejs_compat']);
  assert.deepEqual(options.kvNamespaces,['OAUTH_KV']);
  assert.deepEqual(options.durableObjects,{REGISTRY:{className:'Registry',useSQLite:true},WORKSPACES:{className:'Workspace',useSQLite:true}});
  assert.deepEqual(options.bindings,{BOOTSTRAP_SECRET:'synthetic-bootstrap',RECOVERY_SECRET:'synthetic-recovery',
    ISSUER_URL:'https://capacity.test',CANONICAL_STORAGE_MODE:'prepare',PROVIDER_WRITES_ENABLED:'false'});
  assert.throws(()=>browserWorkerOptions({...config,kv_namespaces:[{binding:'OTHER_KV'}]},substitutions),/bindings/);
  assert.throws(()=>browserWorkerOptions({...config,migrations:[{tag:'v1',new_sqlite_classes:['Workspace']}]},substitutions),/migrations/);
  assert.throws(()=>browserWorkerOptions({...config,vars:{...config.vars,PROVIDER_WRITES_ENABLED:'true'}},substitutions),/provider writes/);
  assert.throws(()=>browserWorkerOptions(config,{...substitutions,ISSUER_URL:'https://fixture.invalid'}),/isolated Gateway origin/);
});

test('REM-R74 release ZIP timestamps produce identical bytes across time zones',()=>{
  const command=[
    'import {zipSync} from "fflate";',
    'import {releaseZipOptions} from "./scripts/release-zip-options.ts";',
    'process.stdout.write(zipSync({"fixture.txt":Buffer.from("Perch")},releaseZipOptions));',
  ].join('\n');
  const build=(timezone:string)=>{
    const result=spawnSync(process.execPath,['--import','tsx','--input-type=module','--eval',command],{
      env:{...process.env,TZ:timezone},
    });
    assert.equal(result.status,0,result.stderr.toString());
    return result.stdout;
  };
  const utc=build('UTC');
  assert.equal(utc.readUInt16LE(10),0);
  assert.equal(utc.readUInt16LE(12),(20<<9)|(1<<5)|1);
  assert.deepEqual(build('Europe/Warsaw'),utc);
  assert.deepEqual(build('America/Los_Angeles'),utc);
});
