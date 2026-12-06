import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { sourceIdentity } from './conformance-source.mjs';

export const hash = bytes => createHash('sha256').update(bytes).digest('hex');
export function testFiles(tier) {
  const dirs = tier === 'browser' ? ['tests/browser'] : ['tests/unit', 'tests/integration'];
  const source = execFileSync('git', ['ls-files', '-z', '--', ...dirs], {encoding:'utf8'});
  return source.split('\0').filter(path => /^tests\/(unit|integration|browser)\/[^/]+\.test\.ts$/.test(path)).sort();
}
export function runnerArguments(tier, files) {
  return ['--import', 'tsx', '--test', '--test-concurrency=' + (tier === 'browser' ? 1 : 2),
    '--test-reporter=tap', '--test-reporter-destination=stderr',
    '--test-reporter=./scripts/test-evidence.mjs', '--test-reporter-destination=stdout', ...files];
}
export function qualificationContext(tier) {
  const files = testFiles(tier);
  if (!files.length) throw Error('Empty qualification test inventory');
  const source = sourceIdentity();
  const packageFiles = ['package.json', 'package-lock.json'];
  const artifactDigests = {};
  if (tier === 'browser') {
    const releasePath = 'dist/RELEASE.json', manifest = readFileSync(releasePath);
    const release = JSON.parse(manifest.toString('utf8'));
    if (release.sourceDirty !== false || release.sourceCommit !== source.sourceCommit ||
        release.sourceTree !== source.sourceTree || !Array.isArray(release.artifacts))
      throw Error('Browser release manifest does not identify the exact qualification source');
    artifactDigests[releasePath] = hash(manifest);
    for (const name of ['perch-mcp-firefox.xpi', 'perch-mcp-cloudflare.zip', 'perch-agent-knowledge.zip']) {
      const path = 'dist/' + name, bundle = readFileSync(path), digest = hash(bundle);
      const matches = release.artifacts.filter(entry => entry?.path === name);
      if (matches.length !== 1 || matches[0].sha256 !== digest || matches[0].bytes !== bundle.length)
        throw Error(name + ' differs from the exact browser qualification release');
      artifactDigests[path] = digest;
    }
  }
  const digests = paths => Object.fromEntries(paths.map(path => [path, hash(readFileSync(path))]));
  return {source, files, runtime:process.version, platform:process.platform, arch:process.arch,
    browser:tier === 'browser' ? execFileSync('firefox-devedition', ['--version'], {encoding:'utf8'}).trim() : null,
    packageDigests:digests(packageFiles), artifactDigests, argv:runnerArguments(tier, files), filters:[]};
}

export function testId(row) {
  return hash(JSON.stringify([row.file,row.parentId,row.line,row.column,row.name,row.ordinal]));
}
export function checkRunInventory(manifest, data, raw, expected) {
  if (!manifest || !data || manifest.schemaVersion !== 1 || data.schemaVersion !== 3 ||
      !/^[a-f0-9-]{36}$/.test(manifest.runId) || manifest.runId !== data.runId ||
      manifest.evidenceSha256 !== hash(raw) || JSON.stringify(manifest.context) !== JSON.stringify(expected) ||
      !Array.isArray(manifest.discovered) || manifest.discovered.length !== data.cases.length) return false;
  const files = new Set(expected.files);
  const byId = new Map();
  for (const row of manifest.discovered) {
    if (!files.has(row.file) || typeof row.name !== 'string' || !row.name ||
        !['ordinal','line','column'].every(field => Number.isSafeInteger(row[field]) && row[field] > 0) ||
        row.id !== testId(row) || byId.has(row.id)) return false;
    byId.set(row.id,row);
  }
  const unmatched = new Set(byId.keys()), observed = new Set();
  for (const row of data.cases) {
    const discovered = byId.get(row.id);
    if (!discovered || !unmatched.delete(row.id) || row.file !== discovered.file || row.name !== discovered.name ||
        row.parentId !== discovered.parentId || row.status !== 'PASS') return false;
    // A suite/test parent may be a wrapper excluded from terminal counts, so
    // the launcher verifies it in the start stream and seals the parent ID.
    if (row.parentId !== null && !/^[a-f0-9]{64}$/.test(row.parentId)) return false;
    observed.add(row.file);
  }
  return unmatched.size === 0 && observed.size === files.size && manifest.exitCode === 0;
}
