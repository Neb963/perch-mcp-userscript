import {readFileSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
const git=(...args)=>execFileSync('git',args,{encoding:'utf8'}).trim();
const sha=path=>createHash('sha256').update(readFileSync(path)).digest('hex');
export function sourceIdentity(){
  const sourceCommit=git('rev-parse','HEAD'),sourceTree=git('rev-parse','HEAD^{tree}');
  if(git('status','--porcelain','--untracked-files=no'))throw new Error('Conformance requires a clean tracked source tree');
  if(process.env.PERCH_EXPECTED_COMMIT&&process.env.PERCH_EXPECTED_COMMIT!==sourceCommit)throw new Error('Wrong source checkout');
  return {sourceCommit,sourceTree,specSha256:sha('SPEC.md'),wireFixtureSha256:sha('tests/fixtures/mcp-wire-v2.json'),
    mappingSha256:sha('tests/conformance-cases.json')};
}
