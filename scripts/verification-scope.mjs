import {readFileSync} from 'node:fs';

// Explicit packaging/consumer boundaries. Unknown paths, runtime and normative
// changes must take the full path.
const docs = new Set(['README.md','AGENTS.md','docs/OPERATOR.md','todo.md','memory.md','learned.md','ci-guidelines.md']);
const knowledge = /^(?:knowledge\/(?:START-HERE|AGENT-INSTRUCTIONS|GENERATOR-DEVELOPMENT)\.md|knowledge\/references\/(?:engineering|public-source-review)\.md|knowledge\/skills\/[a-z0-9-]+\/SKILL\.md)$/;
// Only verifier/test changes can use the artifact checkpoint. Runtime,
// contract, build inputs and workflow changes deliberately remain full.
const artifact = new Set(['scripts/verify-artifacts.ts','tests/integration/execution-worker.test.ts']);
const paths = readFileSync(0,'utf8').split('\0').filter(Boolean);
const scope = paths.length && paths.every(path=>docs.has(path)||knowledge.test(path))
  ? paths.some(path=>knowledge.test(path))?'knowledge':'docs'
  : paths.length && paths.every(path=>docs.has(path)||artifact.has(path))?'artifact':'full';
console.log(scope);
