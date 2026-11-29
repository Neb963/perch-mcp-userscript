import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {execFileSync,spawnSync} from 'node:child_process';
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
