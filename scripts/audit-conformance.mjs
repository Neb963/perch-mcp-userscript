import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { dirname } from 'node:path';
import { execFileSync } from 'node:child_process';
import { sourceIdentity } from './conformance-source.mjs';
import { parseSpecification } from './specification-grammar.mjs';
import { checkRunInventory, qualificationContext } from './qualification-inventory.mjs';

const identity = sourceIdentity(), { sourceCommit, sourceTree } = identity;
const listTests = (dirs, pattern) => new Set(
  execFileSync('git', ['ls-files', '-z', '--', ...dirs], { encoding: 'utf8' })
    .split('\0').filter((path) => pattern.test(path)),
);
const trackedTests = listTests(['tests/unit', 'tests/integration'], /^tests\/(unit|integration)\/[^/]+\.test\.ts$/);
const trackedBrowserTests = listTests(['tests/browser'], /^tests\/browser\/[^/]+\.test\.ts$/);

const spec = readFileSync('SPEC.md', 'utf8');
const {clauses, obligations, caseGroups, unstructured, grammarVersion} = parseSpecification(spec);

const definitions = JSON.parse(readFileSync('tests/conformance-cases.json', 'utf8'));
if (definitions.schemaVersion !== 1 || !Array.isArray(definitions.cases)) throw new Error('Invalid case schema');
const identifiers = new Map(), selectors = new Set();
for (const c of definitions.cases) {
  if (typeof c.id !== 'string' || !/^([A-Z]+-\d+):[a-z0-9-]+$/.test(c.id) || identifiers.has(c.id))
    throw new Error('Invalid/duplicate case ' + c.id);
  identifiers.set(c.id, c);
  if (!caseGroups.has(c.id)) throw new Error('Unreferenced case definition ' + c.id);
  if (!Array.isArray(c.clauses) || !c.clauses.length || new Set(c.clauses).size !== c.clauses.length || !c.clauses.includes(c.id.split(':')[0]))
    throw new Error('Invalid case mapping ' + c.id);
  if (c.clauses.some(id => !caseGroups.get(c.id).has(id))) throw new Error('Unreferenced case mapping ' + c.id);
  for (const cid of c.clauses) if (!clauses.get(cid)?.includes(c.tier)) throw new Error('Unknown clause/tier ' + cid + ' ' + c.tier + ' in ' + c.id);
  if (c.file === null && c.name === null) {
    if (!c.description) throw new Error('Missing planned case purpose ' + c.id);
    if (c.tier === 'Unit' || c.tier === 'Integration' || (c.tier === 'Browser' && trackedBrowserTests.size > 0))
      throw new Error('Executable tier requires mapped test selector ' + c.id);
    continue;
  }
  const dir = c.tier === 'Unit' ? 'unit' : c.tier === 'Integration' ? 'integration' : c.tier === 'Browser' ? 'browser' : null;
  const tracked = c.tier === 'Browser' ? trackedBrowserTests : trackedTests;
  if (!dir || typeof c.file !== 'string' || !new RegExp('^tests/' + dir + '/[^/]+\\.test\\.ts$').test(c.file) || !existsSync(c.file) || !tracked.has(c.file) || typeof c.name !== 'string' || !c.name.trim())
    throw new Error('Invalid case selector/tier ' + c.id);
  const key = c.file + '\0' + c.name;
  if (selectors.has(key)) throw new Error('Duplicate test selector ' + c.id);
  selectors.add(key);
}
for (const o of obligations.values()) for (const id of o.cases) {
  const c = identifiers.get(id);
  if (c && (c.tier !== o.tier || !c.clauses.includes(o.clause))) throw new Error('Wrong mandatory case mapping ' + o.id + ' -> ' + id);
}

function arg(name) { const at = process.argv.indexOf(name); return at < 0 ? null : process.argv[at + 1]; }
function ingestEvidence(path, expectedFiles, tier, manifestPath) {
  if (!path) return { data: null, outcomes: new Map(), missingFiles: [...expectedFiles].sort(), consistent: false, runnerComplete: false };
  const raw = readFileSync(path, 'utf8');
  const data = JSON.parse(raw);
  if (![2, 3].includes(data.schemaVersion) || Object.entries(identity).some(([k, v]) => data[k] !== v) || !Array.isArray(data.cases))
    throw new Error('Test evidence does not identify exact current source');
  const manifest = manifestPath ? JSON.parse(readFileSync(manifestPath, 'utf8')) : null;
  const inventoryVerified = !!manifest && manifest.tier === tier && data.schemaVersion === 3 &&
    checkRunInventory(manifest, data, raw, qualificationContext(tier));
  const outcomes = new Map(), observed = new Set(), countsOut = { PASS: 0, FAIL: 0, SKIPPED: 0, TODO: 0 };
  for (const c of data.cases) {
    if (typeof c.file !== 'string' || !expectedFiles.has(c.file) || typeof c.name !== 'string' || !c.name || !['PASS', 'FAIL', 'SKIPPED', 'TODO'].includes(c.status))
      throw new Error('Invalid test outcome');
    observed.add(c.file);
    countsOut[c.status]++;
    const key = c.file + '\0' + c.name;
    const seen = outcomes.get(key) ?? [];
    seen.push(c.status);
    outcomes.set(key, seen);
  }
  const missingFiles = [...expectedFiles].filter((p) => !observed.has(p)).sort();
  const counts = data.summary?.counts;
  // Count concrete test outcomes, not suite wrappers or an asserted runner summary.
  const consistent = !!counts && data.cases.length === counts.tests &&
    countsOut.PASS === counts.passed && countsOut.SKIPPED === counts.skipped &&
    countsOut.TODO === counts.todo && countsOut.FAIL === counts.failed + counts.cancelled;
  const runnerComplete = inventoryVerified && missingFiles.length === 0 && consistent && data.summary?.success === true &&
    Number.isSafeInteger(counts?.tests) && counts.tests > 0 &&
    counts.passed === counts.tests && ['failed', 'cancelled', 'skipped', 'todo'].every((k) => counts[k] === 0);
  return { data, outcomes, missingFiles, consistent, runnerComplete, inventoryVerified };
}

const unitInt = ingestEvidence(arg('--evidence'), trackedTests, 'offline', arg('--offline-run-manifest'));
const browserEvPath = arg('--browser-evidence');
const browser = ingestEvidence(browserEvPath, trackedBrowserTests, 'browser', arg('--browser-run-manifest'));
const browserEvaluated = !!browser.data;

const results = definitions.cases.map((c) => {
  if (c.tier === 'Owner') return { id: c.id, clauses: c.clauses, tier: c.tier, status: 'PENDING_OWNER' };
  if (c.tier === 'Browser') {
    if (c.file === null) return { id: c.id, clauses: c.clauses, tier: c.tier, status: 'PENDING_BROWSER' };
    if (!browserEvaluated) return { id: c.id, clauses: c.clauses, tier: c.tier, status: 'PENDING_BROWSER' };
    const seen = browser.outcomes.get(c.file + '\0' + c.name);
    const status = !seen ? 'MISSING_RESULT' : seen.length !== 1 ? 'AMBIGUOUS_RESULT' : seen[0];
    return { id: c.id, clauses: c.clauses, tier: c.tier, status };
  }
  const seen = c.file ? unitInt.outcomes.get(c.file + '\0' + c.name) : null;
  const status = c.file === null ? 'MISSING_CASE' : !unitInt.data ? 'NOT_RUN' : !seen ? 'MISSING_RESULT' : seen.length !== 1 ? 'AMBIGUOUS_RESULT' : seen[0];
  return { id: c.id, clauses: c.clauses, tier: c.tier, status };
});

const byId = new Map(results.map((c) => [c.id, c]));
const atomicResults = [...obligations.values()].map((o) => {
  const cases = o.cases.map((id) => ({ id, status: byId.get(id)?.status ?? 'MISSING_CASE_DEFINITION' }));
  const expected = o.tier === 'Owner' ? 'PENDING_OWNER' : (o.tier === 'Browser' && !browserEvaluated ? 'PENDING_BROWSER' : 'PASS');
  const status = cases.every((c) => c.status === expected) ? expected : 'INCOMPLETE';
  return { ...o, status, cases };
});

const coverage = [];
for (const [id, tiers] of clauses) for (const tier of tiers) {
  const mapped = results.filter((c) => c.clauses.includes(id) && c.tier === tier);
  const atomic = atomicResults.filter((o) => o.clause === id && o.tier === tier);
  const expected = tier === 'Owner' ? 'PENDING_OWNER' : (tier === 'Browser' && !browserEvaluated ? 'PENDING_BROWSER' : 'PASS');
  const status = (!atomic.length || unstructured.has(id)) ? 'UNREVIEWED_OBLIGATIONS' :
    atomic.every((o) => o.status === expected) && mapped.every((c) => c.status === expected) ? expected : 'INCOMPLETE';
  coverage.push({ id, tier, status, obligations: atomic.map((o) => o.id), cases: mapped.map((c) => c.id) });
}

const specificationComplete = coverage.every((x) => x.status !== 'UNREVIEWED_OBLIGATIONS') &&
  atomicResults.every((o) => o.cases.every((c) => c.status !== 'MISSING_CASE_DEFINITION'));
const offlineComplete = unitInt.runnerComplete && specificationComplete &&
  coverage.every((x) => ['PASS', 'PENDING_BROWSER', 'PENDING_OWNER'].includes(x.status));
const browserComplete = browser.runnerComplete && specificationComplete && trackedBrowserTests.size > 0 &&
  coverage.filter((x) => x.tier === 'Browser').every((x) => x.status === 'PASS');

const report = {
  schemaVersion: 2, grammarVersion, ...identity, nodeVersion: unitInt.data?.nodeVersion ?? null, platform: unitInt.data?.platform ?? null,
  testSummary: unitInt.data?.summary ?? null, browserTestSummary: browser.data?.summary ?? null,
  offlineComplete, specificationComplete, evidenceConsistent: unitInt.consistent, missingTestFiles: unitInt.missingFiles,
  offlineRunInventoryVerified: unitInt.inventoryVerified ?? false,
  browserComplete, browserEvidenceConsistent: browser.consistent, missingBrowserTestFiles: browser.missingFiles,
  browserRunInventoryVerified: browser.inventoryVerified ?? false,
  ownerAccepted: false, coverage, atomicResults, results,
};
const out = arg('--out');
if (out) { mkdirSync(dirname(out), { recursive: true }); writeFileSync(out, JSON.stringify(report, null, 2) + '\n'); }
console.log(JSON.stringify({
  sourceCommit, sourceTree, clauses: clauses.size, obligations: obligations.size, cases: results.length,
  evidenceConsistent: unitInt.consistent, missingTestFiles: unitInt.missingFiles.length,
  browserEvidenceConsistent: browser.consistent, missingBrowserTestFiles: browser.missingFiles.length,
  specificationComplete, offlineComplete, browserComplete,
  unresolved: coverage.filter((c) => c.status !== 'PASS').length,
}));
const requireBrowser = process.argv.includes('--require-browser') || browserEvaluated;
if (process.argv.includes('--strict') && (!offlineComplete || (requireBrowser && !browserComplete))) process.exitCode = 1;
