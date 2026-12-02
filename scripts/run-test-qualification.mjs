import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { qualificationContext, hash } from './qualification-inventory.mjs';
import { resolve } from 'node:path';

const [tier, evidencePath, manifestPath, ...extra] = process.argv.slice(2);
if (!['offline','browser'].includes(tier) || !evidencePath || !manifestPath || extra.length)
  throw Error('Usage: node scripts/run-test-qualification.mjs offline|browser EVIDENCE MANIFEST');
if (resolve(evidencePath) === resolve(manifestPath)) throw Error('Evidence and manifest require separate output files');
const context = qualificationContext(tier);
const runId = randomUUID();
const env = {...process.env, PERCH_QUALIFICATION_RUN_ID:runId};
delete env.NODE_OPTIONS;
delete env.NODE_TEST_CONTEXT;
const started = new Date().toISOString();
const child = spawnSync(process.execPath, context.argv, {
  env, stdio:['ignore','pipe','inherit'], maxBuffer:16 * 1024 * 1024,
});
if (child.error) throw child.error;
if (child.signal || child.status === null) throw Error('Qualification runner was interrupted');
if (!child.stdout.length) throw Error('Qualification runner produced no evidence');
if (JSON.stringify(qualificationContext(tier)) !== JSON.stringify(context))
  throw Error('Qualification inputs changed during execution');
const {discovered, ...data} = JSON.parse(child.stdout);
if (data.runId !== runId || !Array.isArray(discovered)) throw Error('Runner did not return its discovery stream');
const raw = JSON.stringify(data, null, 2) + '\n';
writeFileSync(evidencePath, raw);
writeFileSync(manifestPath, JSON.stringify({
  schemaVersion:1, runId, tier, context, discovered, exitCode:child.status, started,
  finished:new Date().toISOString(), evidenceSha256:hash(raw),
}, null, 2) + '\n');
console.log(JSON.stringify({tier,runId,summary:data.summary}));
process.exitCode = child.status;
