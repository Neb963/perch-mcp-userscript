/** Older MCP consumers and model-function converters require concrete
 * object properties at the root. This is a discovery projection only.
 * Canonical Zod admission still enforces the exact alternative and every
 * permission, limit, precondition and operationKey rule. */
export function discoveryInputSchema(schema:Record<string,unknown>):Record<string,unknown>{
  if(!Array.isArray(schema.anyOf))return schema;
  const branches=schema.anyOf as Record<string,unknown>[];
  if(!branches.length||branches.some(b=>b.type!=="object"||!b.properties||typeof b.properties!=="object"))
    return schema;
  const variants=new Map<string,Record<string,unknown>[]>();
  for(const b of branches)for(const [name,value] of Object.entries(b.properties as Record<string,Record<string,unknown>>)){
    const list=variants.get(name)??[];
    if(!list.some(v=>JSON.stringify(v)===JSON.stringify(value)))list.push(value);
    variants.set(name,list);
  }
  const properties=Object.fromEntries([...variants].map(([name,values])=>[name,values.length===1?values[0]:{anyOf:values}]));
  const first=Array.isArray(branches[0]!.required)?branches[0]!.required as string[]:[];
  const required=first.filter(name=>branches.every(b=>Array.isArray(b.required)&&b.required.includes(name)));
  return {type:"object",properties,required,additionalProperties:false};
}
export const branchGuidance:Record<string,string>={
  write:" Inline mode: supply files (and omit mode or use inline). Binary modes: start requires path, totalBytes, sha256 and encoding; chunk requires transferId, offset and data; commit/abort require transferId. Never mix fields from different modes. The exact mode-specific contract is enforced at runtime.",
  set_viewport_size:" Supply either reset=true or both width and height, never both alternatives. The exact contract is enforced at runtime.",
};

/** Operator-selected diagnostic visibility only. Never changes Grant,
 * authorization, permissions, invocation validation or Workspace routing. */
export type DiscoveryProfile="full"|"without-batch"|"minimal";
export function isDiscoveryProfile(value:unknown):value is DiscoveryProfile{
  return value==="full"||value==="without-batch"||value==="minimal";
}
export function selectDiscoveryTools<T extends {name:string}>(tools:readonly T[],profile:DiscoveryProfile):T[]{
  return tools.filter(tool=>profile==="full"||
    (profile==="without-batch"&&tool.name!=="batch")||
    (profile==="minimal"&&tool.name==="workspace_status"));
}
