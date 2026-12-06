import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { unzipSync } from 'fflate';
import type { MiniflareOptions } from 'miniflare';
import { z } from 'zod/v4';

const packageConfigSchema = z.object({
  main: z.literal('worker.mjs'),
  compatibility_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  compatibility_flags: z.array(z.string()),
  durable_objects: z.object({bindings:z.array(z.object({name:z.string(),class_name:z.string()}))}),
  migrations: z.array(z.strictObject({tag:z.string(),new_sqlite_classes:z.array(z.string())})),
  kv_namespaces: z.array(z.object({binding:z.string()})),
  vars: z.record(z.string().regex(/^[A-Z_][A-Z_0-9]*$/),z.string()),
});

export const browserWorkerSubstitutions = ['BOOTSTRAP_SECRET','RECOVERY_SECRET','ISSUER_URL'] as const;
export type BrowserWorkerSubstitutions = Record<typeof browserWorkerSubstitutions[number], string>;

export function browserWorkerOptions(config: unknown, substitutions: BrowserWorkerSubstitutions) {
  const parsed = packageConfigSchema.parse(config);
  const classes = new Set(parsed.migrations.flatMap(entry=>entry.new_sqlite_classes));
  const durable = parsed.durable_objects.bindings;
  if (durable.length !== 2 || classes.size !== 2 || !classes.has('Registry') || !classes.has('Workspace') ||
      !durable.some(row=>row.name==='REGISTRY'&&row.class_name==='Registry') ||
      !durable.some(row=>row.name==='WORKSPACES'&&row.class_name==='Workspace') ||
      parsed.kv_namespaces.length!==1 || parsed.kv_namespaces[0]?.binding!=='OAUTH_KV')
    throw new Error('The packaged Worker bindings and SQLite migrations differ from the offline fixture.');
  if(parsed.vars.PROVIDER_WRITES_ENABLED!=='false')
    throw new Error('The packaged Browser fixture requires provider writes disabled.');
  if(substitutions.ISSUER_URL!=='https://capacity.test')
    throw new Error('The packaged Browser fixture requires its isolated Gateway origin.');
  const {BOOTSTRAP_SECRET,RECOVERY_SECRET,ISSUER_URL}=substitutions;
  return {
    compatibilityDate:parsed.compatibility_date,compatibilityFlags:parsed.compatibility_flags,
    durableObjects:Object.fromEntries(durable.map(row=>[row.name,{className:row.class_name,useSQLite:true}])),
    kvNamespaces:parsed.kv_namespaces.map(row=>row.binding),bindings:{...parsed.vars,BOOTSTRAP_SECRET,RECOVERY_SECRET,ISSUER_URL},
  } satisfies MiniflareOptions;
}

const fixtureVariables = ['SQL_TELEMETRY_ENABLED','CANONICAL_STORAGE_MODE','PUSH_NOTIFICATIONS_ENABLED',
  'BINARY_PAYLOADS_ENABLED','ADMISSION_BUDGET_ENABLED','PROVIDER_WRITES_ENABLED','NATIVE_ACTIONS_ENABLED',
  'DEVELOPMENT_CONTRACT_V2_ENABLED','DEVELOPMENT_CONTRACT_V2_EXECUTION_ENABLED','ALLOWED_ORIGINS'];

export async function readBrowserWorkerPackage(path: string, substitutions: BrowserWorkerSubstitutions) {
  const archive = await readFile(path), files = unzipSync(archive);
  if(!files['worker.mjs']||!files['wrangler.json'])throw new Error('The Worker package lacks its module or configuration.');
  const decoder = new TextDecoder('utf-8',{fatal:true});
  const config=JSON.parse(decoder.decode(files['wrangler.json']));
  const options=browserWorkerOptions(config,substitutions);
  const variables=Object.fromEntries(fixtureVariables.filter(name=>Object.hasOwn(options.bindings,name))
    .map(name=>[name,options.bindings[name]]));
  return {options,script:decoder.decode(files['worker.mjs']),evidence:{
    workerZipSha256:createHash('sha256').update(archive).digest('hex'),
    configSha256:createHash('sha256').update(files['wrangler.json']).digest('hex'),
    variables,compatibilityDate:options.compatibilityDate,compatibilityFlags:options.compatibilityFlags,
    offlineSubstitutions:browserWorkerSubstitutions,
  }};
}
