import {test} from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync, spawnSync} from 'node:child_process';
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

const scope=(...paths:string[])=>execFileSync(process.execPath,['scripts/verification-scope.mjs'],{
  input:paths.length?paths.join('\0')+'\0':'',encoding:'utf8'
}).trim();

test('CI scopes only verified documentation and knowledge package paths',()=>{
  assert.equal(scope('README.md','docs/OPERATOR.md','todo.md'),'docs');
  assert.equal(scope('knowledge/START-HERE.md','knowledge/skills/kv-plugin/SKILL.md'),'knowledge');
  assert.equal(scope('memory.md','knowledge/references/engineering.md'),'knowledge');
  assert.equal(scope('scripts/verify-artifacts.ts','tests/integration/execution-worker.test.ts','todo.md'),'artifact');
  assert.equal(scope('scripts/verify-artifacts.ts','knowledge/START-HERE.md'),'full');
  assert.equal(scope('tests/integration/execution-worker.test.ts','apps/extension/src/compute.ts'),'full');
  for(const path of ['SPEC.md','package.json','package-lock.json','apps/extension/src/state-broker.ts',
    'apps/gateway/src/workspace.ts','packages/contracts/src/development-v2.ts',
    'tests/conformance-cases.json','tests/browser/firefox-xpi.test.ts','tests/browser/firefox-obligations.test.ts',
    'scripts/conformance-source.mjs','scripts/test-evidence.mjs','scripts/audit-conformance.mjs',
    'scripts/build.ts','.github/workflows/verify-userscript.yml',
    'knowledge/extra.md','docs/unknown.md','knowledge/skills/kv-plugin/extra.js',
    'knowledge/skills/../SKILL.md','README.md\napps/gateway/src/workspace.ts']){
    assert.equal(scope(path),'full',path);
    assert.equal(scope('todo.md',path),'full',path);
  }
  assert.equal(scope(),'full');
});

test('REM-R73 targeted, failed, cancelled and changed-tree checkpoints cannot qualify a release', () => {
  const directory=mkdtempSync(join(tmpdir(),'perch-qualification-marker-'));
  const path=join(directory,'full-qualification.json');
  const base={schemaVersion:1,scope:'full',result:'PASS',repository:'fixture/perch',runId:'19',
    sourceCommit:'a'.repeat(40),sourceTree:'b'.repeat(40)};
  const check=()=>spawnSync(process.execPath,['scripts/qualification-marker.mjs','check',path,
    base.repository,base.runId,base.sourceCommit,base.sourceTree],{encoding:'utf8'}).status;
  try {
    writeFileSync(path,JSON.stringify(base));
    assert.equal(check(),0);
    for(const invalid of [{scope:'docs'},{scope:'knowledge'},{scope:'artifact'},{result:'FAIL'},
      {result:'CANCELLED'},{runId:'18'},{sourceCommit:'c'.repeat(40)},{sourceTree:'c'.repeat(40)}]){
      writeFileSync(path,JSON.stringify({...base,...invalid}));
      assert.notEqual(check(),0);
    }
    const workflow=readFileSync('.github/workflows/verify-userscript.yml','utf8');
    assert.match(workflow,/\n  merge_group:\n  push:\n    branches: \[main\]/);
    assert.match(workflow,/name: Full release qualification\n    needs: verify\n    if: \$\{\{ !cancelled\(\) \}\}/);
    assert.match(workflow,/Provision pinned Firefox Developer Edition\n        if: .*artifacts\.outcome == 'success'.*inputs\.qualification == true/);
    assert.match(workflow,/Packaged Firefox browser conformance.*\n        if: .*firefox\.outcome == 'success'.*inputs\.qualification == true/);
    assert.match(workflow,/Publish conformance evidence\n        if: \$\{\{ !cancelled\(\)/);
  } finally {
    rmSync(directory,{recursive:true,force:true});
  }
});
