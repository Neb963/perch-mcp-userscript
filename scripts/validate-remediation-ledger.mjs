import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {readFileSync} from 'node:fs';

const root = new URL('../', import.meta.url);
const ledger = JSON.parse(readFileSync(new URL('docs/remediation/ledger.json', root), 'utf8'));
const sha = /^[a-f0-9]{40}$/;
const sha256 = /^[a-f0-9]{64}$/;
const packageId = index => `R${String(index + 1).padStart(2, '0')}`;

assert.equal(ledger.schema_version, 1);
assert.equal(ledger.branch, 'codex/perch-remediation');
assert.deepEqual(ledger.inventory, {packages: 77, requirements: 687, gates: 14, findings: 296});
assert.deepEqual(ledger.packages.map(row => row.id).sort(), Array.from({length: 77}, (_, index) => packageId(index)));
assert.deepEqual(ledger.gates.map(row => row.id).sort(), [
  'E0.01', 'E0.02', 'E0.03', 'E0.04', 'E0.05', 'G01', 'G02', 'G03', 'G04', 'G05', 'G06', 'G07', 'G08', 'G09',
]);

const packages = new Set();
const counts = {};
const commits = new Set([ledger.code_checkpoint.commit]);
let requirements = 0;
for (const [index, row] of ledger.packages.entries()) {
  assert.equal(row.order, index + 1, row.id);
  for (const dependency of row.prerequisites) assert.ok(packages.has(dependency), `${row.id} follows ${dependency}`);
  packages.add(row.id);
  counts[row.status] = (counts[row.status] ?? 0) + 1;

  for (const commit of row.commits) commits.add(commit);
  for (const evidence of row.verification.runs) {
    assert.match(evidence.sha256, sha256, `${row.id} evidence digest`);
    assert.ok(evidence.file && !/[\\/]/.test(evidence.file), `${row.id} evidence basename`);
    assert.ok(Number.isSafeInteger(evidence.bytes) && evidence.bytes > 0, `${row.id} evidence length`);
  }
  for (const [position, requirement] of row.requirements.entries()) {
    assert.equal(requirement.id, `${row.id}.${String(position + 1).padStart(2, '0')}`);
    assert.ok(requirement.requirement && requirement.status && requirement.verification_status, requirement.id);
    if (requirement.status === 'implemented') {
      assert.ok(row.commits.length && requirement.implementation_evidence && requirement.verification_refs, requirement.id);
    } else {
      assert.ok(row.next_step && requirement.next_step && requirement.blocker, requirement.id);
    }
    requirements++;
  }
}
assert.equal(requirements, ledger.inventory.requirements);
assert.deepEqual(counts, ledger.status_counts);

const auditTargets = new Set([...packages, ...ledger.gates.map(row => row.id)]);
const findings = ledger.finding_inventory;
assert.match(findings.specification_sha256, sha256);
assert.equal(findings.default_closure, 'pending_independent_disposition');
const auditIds = new Set();
const auditCounts = {};
for (const finding of findings.entries) {
  assert.match(finding.id, /^(?:A01|[PG]-A0[2-9])\/(?:H-)?A0[1-9]-[FH]?\d{2,3}$/);
  assert.ok(!auditIds.has(finding.id), finding.id);
  auditIds.add(finding.id);
  assert.match(finding.audit_disposition, /^[CNRQH]$/, finding.id);
  auditCounts[finding.audit_disposition] = (auditCounts[finding.audit_disposition] ?? 0) + 1;
  assert.ok(finding.references.length, finding.id);
  assert.equal(new Set(finding.references).size, finding.references.length, finding.id);
  for (const reference of finding.references) assert.ok(auditTargets.has(reference), finding.id + ' ' + reference);
}
assert.equal(auditIds.size, ledger.inventory.findings);
assert.deepEqual(auditCounts, {C: 171, N: 70, R: 12, Q: 18, H: 25});
assert.deepEqual(auditCounts, findings.audit_counts);

for (const commit of commits) assert.match(commit, sha);
const gitOptions = {cwd: root, encoding: 'utf8'};
const requested = [...commits];
const objects = execFileSync('git', ['cat-file', '--batch-check=%(objectname) %(objecttype)'], {
  ...gitOptions, input: `${requested.join('\n')}\n`,
}).trim().split('\n');
assert.deepEqual(objects, requested.map(commit => `${commit} commit`));
const tree = execFileSync('git', ['rev-parse', `${ledger.code_checkpoint.commit}^{tree}`], gitOptions).trim();
assert.equal(tree, ledger.code_checkpoint.tree);
execFileSync('git', ['merge-base', '--is-ancestor', ledger.code_checkpoint.commit, 'HEAD'], gitOptions);
console.log(`Remediation ledger verified for ${ledger.inventory.packages} packages, ${requirements} requirements, ${ledger.inventory.gates} gates and ${auditIds.size} findings.`);
