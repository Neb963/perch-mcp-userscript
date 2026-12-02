import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const sha = /^[a-f0-9]{40}$/;
export function isSuccessfulQualification(marker, expected) {
  return marker?.schemaVersion === 1 && marker.scope === 'full' && marker.result === 'PASS' &&
    marker.repository === expected.repository && marker.runId === expected.runId &&
    sha.test(marker.sourceCommit) && sha.test(marker.sourceTree) &&
    marker.sourceCommit === expected.sourceCommit && marker.sourceTree === expected.sourceTree;
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [action, path, ...args] = process.argv.slice(2);
  if (action === 'write' && args.length === 1) {
    const report = JSON.parse(readFileSync(args[0], 'utf8'));
    if (!report.specificationComplete || !report.offlineComplete || !report.browserComplete ||
        !report.offlineRunInventoryVerified || !report.browserRunInventoryVerified)
      throw Error('Full qualification evidence is incomplete');
    const marker = {schemaVersion:1, scope:'full', result:'PASS',
      repository:process.env.GITHUB_REPOSITORY, runId:process.env.GITHUB_RUN_ID,
      sourceCommit:report.sourceCommit, sourceTree:report.sourceTree};
    if (!marker.repository || !/^\d+$/.test(marker.runId ?? '') || !isSuccessfulQualification(marker, marker))
      throw Error('Invalid full qualification identity');
    writeFileSync(path, JSON.stringify(marker, null, 2) + '\n');
  } else if (action === 'check' && args.length === 4) {
    const [repository, runId, sourceCommit, sourceTree] = args;
    const marker = JSON.parse(readFileSync(path, 'utf8'));
    if (!isSuccessfulQualification(marker, {repository,runId,sourceCommit,sourceTree}))
      throw Error('Missing successful full qualification for the exact checkpoint tree');
  } else throw Error('Invalid full qualification marker command');
}
