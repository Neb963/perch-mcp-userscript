import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { zipSync } from 'fflate';
import { releaseZipOptions } from './release-zip-options.js';
import { developmentToolDefinitions } from '../packages/contracts/src/development-v2.js';
import { discoveryInputSchema, branchGuidance } from '../apps/gateway/src/tool-catalog-compat.js';

// Same normal discovery projection as the gateway; independently checked against actual SDK wire.
export const knowledgeWireTools = developmentToolDefinitions.map(tool=>({
  ...tool,inputSchema:discoveryInputSchema(tool.inputSchema),
  title:tool.name.replaceAll('_',' ').replace(/^./,c=>c.toUpperCase()),
  description:tool.description+(branchGuidance[tool.name]??''),
  securitySchemes:[{type:'oauth2',scopes:['mcp']}],
  _meta:{securitySchemes:[{type:'oauth2',scopes:['mcp']}]},
}));

const exampleTarget = 'w2.exampleWorkspace.12.8';
const examples = {
  discover: {tool:'workspace_status',arguments:{}},
  select: {tool:'read',arguments:{target:exampleTarget,files:[{path:'main.pjs'},{path:'src/asset.png',encoding:'base64'}]}},
  inspect: {tool:'operation_status',arguments:{target:exampleTarget,operationKey:'k2.1795790000000.550e8400-e29b-41d4-a716-446655440000'}},
  batch: {tool:'batch',arguments:{target:exampleTarget,actions:[{tool:'list_files',args:{directories:['src']}},
    {tool:'read',args:{files:[{path:'main.pjs'}]}}]}},
};

export async function buildAgentKnowledge(output: string, version: string, tree: string) {
  const outputDir = output + '/perch-agent-knowledge';
  const files: Record<string, Uint8Array> = {};
  const add = async (path: string, contents: Uint8Array) => {
    await mkdir(dirname(outputDir + '/' + path),{recursive:true});
    await writeFile(outputDir + '/' + path,contents);
    files[path] = contents;
  };
  const encode = (value: string) => new TextEncoder().encode(value);
  for (const path of ['START-HERE.md','AGENT-INSTRUCTIONS.md'])
    await add(path,await readFile('knowledge/'+path));
  const skills = (await readdir('knowledge/skills')).sort();
  if (skills.length!==11) throw new Error('Expected the eleven repository-authored Perchance skills.');
  for (const name of skills) {
    const path = 'skills/' + name + '/SKILL.md';
    await add(path,await readFile('knowledge/'+path));
  }
  await add('references/public-source-review.md',await readFile('knowledge/references/public-source-review.md'));
  await add('references/engineering.md',await readFile('knowledge/references/engineering.md'));
  await add('workflows/generator-development.md',await readFile('knowledge/GENERATOR-DEVELOPMENT.md'));
  const docs = ['# Perch MCP contract v2', '',
    'Use the canonical Target returned by discovery. Replace example keys with current issuedAt milliseconds and a new UUIDv4 for each effectful intent.',
    'If a result is uncertain, retrieve the original Operation and inspect exact current state before proposing a new one.',
    '', '## Examples', '', '```json', JSON.stringify(examples,null,2), '```', '',
  ];
  for (const definition of knowledgeWireTools)
    docs.push('## ' + definition.name,'',definition.description,'','```json',JSON.stringify(definition.inputSchema,null,2),'```','');
  await add('TOOL-REFERENCE.md',encode(docs.join('\n')));
  await add('tool-schemas.json',encode(JSON.stringify({contractVersion:2,tools:knowledgeWireTools},null,2)+'\n'));
  const entries = Object.keys(files).sort().map(path=>({path,bytes:files[path]!.length,
    sha256:createHash('sha256').update(files[path]!).digest('hex')}));
  await add('manifest.json',encode(JSON.stringify({packageVersion:version,contractVersion:2,sourceTree:tree,entries},null,2)+'\n'));
  await writeFile(output+'/perch-agent-knowledge.zip',zipSync(files,releaseZipOptions));
}
