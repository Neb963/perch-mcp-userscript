import {test} from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';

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
