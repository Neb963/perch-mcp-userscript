import { z } from 'zod/v4';
import { browserToolSchemas, developmentToolArgs, requiredPermissionsV2, type BrowserToolV2 } from './development-v2.js';
import { readViewPermitPayload, segmentKindSchema, type SegmentAction, type SegmentRequest } from './operations-v2.js';
import { ToolError } from './errors.js';
import { assertNoPathCollisions, canonicalPath, pathMatchesRules } from './paths.js';
import { v2Permissions } from './target.js';
import { canonicalOperationJson, versionedOperationDigest } from './canonical-operation.js';
import {isCanonicalUuid} from './uuid.js';
import {expandImportPublication,matchesImportPublication} from './import-publication.js';

type PlanTool = BrowserToolV2 | 'workspace_status_verified';
type PlannedSegment = {
  kind: SegmentRequest['kind'];
  invocations: 1 | 2;
  paths?: string[];
  transferId?: string;
  endpointDigests?: string[];
  intentDigest?: string;
  maxStagedPaths?: number;
  previewIntentDigest?:string;
  previewSourceRevision?:string;
  fileChanges?:PlannedFileChange[];
  capture?:{maxDimension:1024|2048;expectedPreviewRevision?:string};
};
type PlannedFileChange={path:string;digest?:string|null;from?:string;basePresent:boolean};
type PlannedAction = {
  index: number;
  tool: PlanTool;
  argsDigest: string;
  permissions: string[];
  segments: PlannedSegment[];
  publicationGroup?: number;
};
export type EffectPlan = {
  version: 1 | 2;
  target: string;
  epoch: number;
  permissions: DispatchIntent['permissions'];
  actions: PlannedAction[];
  previewIntentVersion?:1;
  filePublicationVersion?:1;
};

export type EffectRisk='READ_ONLY'|'TRANSIENT_VIEWPORT'|'MUTATION';

/** Derive generator effect risk from the sealed executable steps. Capture
 * retains its own independent privacy and acquisition authorization. */
export function effectRiskForPlan(plan:EffectPlan):EffectRisk {
  let viewport=false;
  for(const action of plan.actions){
    for(const segment of action.segments){
      if(segment.kind==='read-view'||segment.kind==='capture')continue;
      if(action.tool!=='set_viewport_size'||segment.kind!=='preview-effect')return 'MUTATION';
      viewport=true;
    }
  }
  return viewport?'TRANSIENT_VIEWPORT':'READ_ONLY';
}

const timestamp=z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
const admittedPermissions=z.array(z.enum(v2Permissions)).max(v2Permissions.length);
const dispatchIntentBase=z.strictObject({
  attemptId:z.string().uuid().refine(value=>isCanonicalUuid(value)),reconcileAt:timestamp,deadlineMs:timestamp,
  permissionRevision:timestamp,policyRevision:timestamp,
  planDigest:z.string().regex(versionedOperationDigest),
  permissions:admittedPermissions,
});
const intentKindSchema=z.enum(['read-view','public-get','public-post','save']);
export const carriesAdmittedIntent=(kind:SegmentRequest['kind']):kind is z.infer<typeof intentKindSchema>=>
  intentKindSchema.safeParse(kind).success;
const planBoundarySchema=z.strictObject({
  limits:z.partialRecord(segmentKindSchema,z.number().int().min(1).max(128)),
  intents:z.array(z.strictObject({actionIndex:z.number().int().min(0).max(31),
    kind:intentKindSchema,digest:z.string().regex(/^[a-f0-9]{64}$/)})).max(32),
});
const actionBoundarySchema=z.array(z.strictObject({
  index:z.number().int().min(0).max(31),kind:segmentKindSchema,invocations:z.union([z.literal(1),z.literal(2)]),
  digest:z.string().regex(/^[a-f0-9]{64}$/).optional(),omittable:z.literal(true).optional(),
  stagedCompute:z.literal(true).optional(),previewIntentDigest:z.string().regex(/^[a-f0-9]{64}$/).optional(),
  previewSourceRevision:z.string().min(1).max(512).optional(),
  filePublication:z.literal(true).optional(),
  resultPublication:z.literal(true).optional(),
})).max(64);
export const dispatchIntentSchema=z.discriminatedUnion('version',[
  dispatchIntentBase.extend({version:z.literal(1)}),
  dispatchIntentBase.extend({version:z.literal(2),
    allowedKinds:z.array(segmentKindSchema).max(segmentKindSchema.options.length).refine(kinds=>new Set(kinds).size===kinds.length)}),
  dispatchIntentBase.extend({version:z.literal(3),boundary:planBoundarySchema}),
  dispatchIntentBase.extend({version:z.literal(4),steps:actionBoundarySchema,captureFlightVersion:z.literal(1).optional()}),
]);
export type DispatchIntent=z.infer<typeof dispatchIntentSchema>;

export function effectPlanSteps(plan:EffectPlan,features?:{captureFlightVersion?:1;previewIntentVersion?:1;
  filePublicationVersion?:1;resultPublicationVersion?:1}):z.infer<typeof actionBoundarySchema> {
  return actionBoundarySchema.parse(plan.actions.flatMap(action=>{
    if(action.publicationGroup!==undefined&&action.publicationGroup!==action.index)return [];
    return action.segments.map(segment=>({index:action.index,kind:segment.kind,
      invocations:segment.kind==='capture'&&features?.captureFlightVersion===1?1:segment.invocations,
      ...(segment.intentDigest?{digest:segment.intentDigest}:{}),
      ...(features?.previewIntentVersion===1&&segment.previewIntentDigest?{previewIntentDigest:segment.previewIntentDigest,
        ...(segment.previewSourceRevision?{previewSourceRevision:segment.previewSourceRevision}:{})}:{}),
      ...(segment.kind==='source-publication'&&action.tool==='execute_js'?{stagedCompute:true}:{}),
      ...(features?.filePublicationVersion===1&&segment.kind==='source-publication'&&
        (segment.fileChanges!==undefined||segment.transferId!==undefined)?{filePublication:true}:{}),
      ...(features?.resultPublicationVersion===1&&segment.kind==='source-publication'&&
        producesResultFiles(action.tool)?{resultPublication:true}:{}),
      ...(segment.kind==='source-publication'&&(action.tool==='execute_js'||action.publicationGroup!==undefined)?{omittable:true}:{})}));
  }));
}

const producesResultFiles=(tool:PlanTool)=>tool==='page_eval'||tool==='fetch_url'||tool==='fetch_generator';

export function resultPublicationMatchesPlan(plan:EffectPlan,action:SegmentAction):boolean {
  const step=plan.actions[action.index],publication=action.resultPublication;
  if(!step||step.index!==action.index||!producesResultFiles(step.tool)||!publication||action.publication||action.filePublication)return false;
  const paths=step.segments.find(entry=>entry.kind==='source-publication')?.paths;
  if(!paths?.length)return false;
  if(step.tool==='fetch_generator'){
    const generators=new Map<string,string[]|undefined>();
    for(const path of paths){
      const selected=/^imports\/([a-z0-9][a-z0-9-]{0,119})\/(.*)$/.exec(path);
      if(!selected)return false;
      const slug=selected[1]!,source=selected[2]!;
      if(!source){
        if(generators.has(slug))return false;
        generators.set(slug,undefined);
      }else{
        const existing=generators.get(slug);
        if(!existing&&generators.has(slug))return false;
        if(existing)existing.push(source);
        else generators.set(slug,[source]);
      }
    }
    const writes=expandImportPublication(publication);
    return writes!==undefined&&matchesImportPublication([...generators].map(([slug,paths])=>({slug,paths})),writes);
  }
  return publication.archives===undefined&&paths.length===publication.writes.length&&
    paths.every((path,index)=>publication.writes[index]![0]===path);
}

/** A grouped write can omit a removal when a path never existed in its base. */
export function filePublicationTool(plan:EffectPlan,action:SegmentAction):'write'|'delete'|'rename'|'batch'|undefined {
  const first=plan.actions[action.index],publication=action.filePublication;
  if(!first||!publication||action.publication||first.index!==action.index||!groupedMutation(first.tool))return;
  const segment=first.segments.find(entry=>entry.kind==='source-publication');
  if(!segment)return;
  try {assertNoPathCollisions(publication.writes.map(([path])=>canonicalPath(path,{write:true})));}
  catch(error){if(error instanceof ToolError)return;throw error;}
  if(segment.transferId!==undefined){
    if(publication.transferId===segment.transferId&&publication.writes.length===1&&publication.writes[0]?.[1]!==null)return 'write';
    return;
  }
  if(publication.transferId!==undefined)return;
  const grouped=first.publicationGroup!==undefined;
  if(grouped&&first.publicationGroup!==first.index)return;
  const steps=grouped?plan.actions.filter(step=>step.publicationGroup===first.index):[first];
  const changes=new Map<string,{digest:string|null|undefined;basePresent:boolean}>();
  for(const step of steps){
    const files=step.segments.find(entry=>entry.kind==='source-publication')?.fileChanges;
    if(!files)return;
    for(const file of files){
      const digest=file.digest!==undefined?file.digest:file.from?changes.get(file.from)?.digest:undefined;
      changes.set(file.path,{digest,basePresent:changes.get(file.path)?.basePresent??file.basePresent});
    }
  }
  for(const [path,digest] of publication.writes){
    const expected=changes.get(path);
    if(!expected||expected.digest!==undefined&&expected.digest!==digest||expected.digest===undefined&&digest===null)return;
    changes.delete(path);
  }
  if([...changes.values()].some(change=>!grouped||change.digest!==null||change.basePresent))return;
  return grouped?'batch':first.tool;
}

export function publicationMatchesPlan(plan:EffectPlan,action:SegmentAction):boolean {
  const step=plan.actions[action.index],publication=action.publication;
  const segment=step?.segments.find(entry=>entry.kind==='source-publication');
  if(step?.tool!=='execute_js'||!segment||!publication||step.index!==action.index||
     segment.maxStagedPaths===undefined||publication.writes.length>segment.maxStagedPaths)return false;
  const paths=publication.writes.map(([path])=>path);
  assertNoPathCollisions(paths);
  return paths.every(path=>pathMatchesRules(path,segment.paths??[]));
}

export type EffectPlanBoundary=z.infer<typeof planBoundarySchema>;
export function effectPlanBoundary(plan:EffectPlan):EffectPlanBoundary {
  const limits:EffectPlanBoundary['limits']={},intents:EffectPlanBoundary['intents']=[];
  for(const action of plan.actions){
    if(action.publicationGroup!==undefined&&action.publicationGroup!==action.index)continue;
    for(const segment of action.segments){
      limits[segment.kind]=(limits[segment.kind]??0)+segment.invocations;
      if(carriesAdmittedIntent(segment.kind)){
        if(!segment.intentDigest)throw new ToolError('INVALID_INPUT','The retained plan lacks an admitted intent digest.');
        intents.push({actionIndex:action.index,kind:segment.kind,digest:segment.intentDigest});
      }
    }
  }
  return planBoundarySchema.parse({limits,intents});
}

export function dispatchIdentityPayload(scope:{operationId:string;target:string;workspaceId:string;
  connectorId:string;grantId:string;bindingRevision:number;epoch:number},intent:DispatchIntent):unknown {
  return [scope.operationId,scope.target,scope.workspaceId,scope.connectorId,scope.grantId,
    scope.bindingRevision,scope.epoch,intent];
}

const segment = (kind: SegmentRequest['kind']): PlannedSegment => ({kind,invocations:1});
const publish = (paths:string[]): PlannedSegment => ({...segment('source-publication'),paths});
const groupedMutation = (tool:PlanTool):tool is 'write'|'rename'|'delete' => tool==='write'||tool==='rename'||tool==='delete';

export function previewEffectIntentPayload(scope:{target:string;stepIndex?:number},tool:BrowserToolV2,args:Record<string,unknown>):string {
  return canonicalOperationJson(['preview-intent-v1',scope.target,scope.stepIndex??null,tool,args]);
}

/** Record the maximum effect scope of canonical admitted arguments. A live
 * permit must still prove the exact action and staged or captured bytes. */
function planSegments(tool:PlanTool, args:Record<string,unknown>, scope:{target:string;stepIndex?:number},
  fingerprint:(value:unknown)=>string, wireDigest?: (value:string)=>string,byteDigest?:(value:Uint8Array)=>string):PlannedSegment[] {
  const withIntent=(kind:z.infer<typeof intentKindSchema>,payload:string):PlannedSegment=>({ ...segment(kind),
    ...(wireDigest?{intentDigest:wireDigest(payload)}:{}) });
  const preview=(name:BrowserToolV2,sourceRevision?:string):PlannedSegment=>({...segment('preview-effect'),
    ...(wireDigest?{previewIntentDigest:wireDigest(previewEffectIntentPayload(scope,name,args)),
      ...(sourceRevision?{previewSourceRevision:sourceRevision}:{})}:{})});
  const files=(paths:string[],changes:PlannedFileChange[]):PlannedSegment=>({...publish(paths),
    ...(byteDigest?{fileChanges:changes}:{})});
  switch(tool){
    case 'read': case 'list_files': case 'generator_info': case 'preview_diagnostics': case 'workspace_status_verified':
      return [];
    case 'write': {
      const request=browserToolSchemas.write.parse(args);
      if('files' in request){
        const paths=request.files.map(file=>file.path);
        if(!byteDigest)return [publish(paths)];
        return [files(paths,request.files.map(file=>{
          const bytes=file.encoding==='utf8'?new TextEncoder().encode(file.content):Uint8Array.from(atob(file.content),char=>char.charCodeAt(0));
          return {path:file.path,digest:byteDigest(bytes),basePresent:file.ifAbsent!==true};
        }))];
      }
      if(request.mode==='commit')return [{...segment('source-publication'),transferId:request.transferId}];
      return [];
    }
    case 'delete': {
      const paths=browserToolSchemas.delete.parse(args).paths.map(file=>file.path);
      return [files(paths,paths.map(path=>({path,digest:null,basePresent:true})))];
    }
    case 'rename': {
      const {moves}=browserToolSchemas.rename.parse(args);
      return [files(moves.flatMap(move=>[move.from,move.to]),moves.flatMap(move=>[
        {path:move.to,from:move.from,basePresent:false,...(move.ifSha256?{digest:move.ifSha256}:{})},
        {path:move.from,digest:null,basePresent:true},
      ]))];
    }
    case 'execute_js': {
      const request=browserToolSchemas.execute_js.parse(args);
      const reads=[...new Set([...(request.access.read??[]),...(request.modules??[]).map(module=>module.path)])];
      const writes=request.access.write??[];
      const readView=readViewPermitPayload(scope.target,request.access,request.modules??[],scope.stepIndex);
      return [
        ...(reads.length||writes.length?[{...withIntent('read-view',readView),paths:[...new Set([...reads,...writes])]}]:[]),
        ...(writes.length?[{...publish([...writes]),...(wireDigest?{maxStagedPaths:request.access.maxWrites??64}:{})}]:[]),
      ];
    }
    case 'capture_page_image': {
      const {maxWidth,maxHeight,expectedPreviewRevision}=browserToolSchemas.capture_page_image.parse(args);
      return [{kind:'capture',invocations:2,...(wireDigest?{capture:{
        maxDimension:Math.max(maxWidth??1024,maxHeight??1024)>1024?2048:1024,
        ...(expectedPreviewRevision?{expectedPreviewRevision}:{})}}:{})}];
    }
    case 'page_eval': {
      const request=browserToolSchemas.page_eval.parse(args);
      return [preview(tool),...(request.resultPath?[publish([request.resultPath])]:[])];
    }
    case 'page_refresh': return [preview(tool,browserToolSchemas.page_refresh.parse(args).intendedSourceRevision)];
    case 'set_viewport_size': return [preview(tool)];
    case 'save_generator': {
      const {intendedSourceRevision,expectedSavedRevision}=browserToolSchemas.save_generator.parse(args);
      return [withIntent('save',JSON.stringify([scope.target,intendedSourceRevision,expectedSavedRevision]))];
    }
    case 'fetch_url': {
      const {requests}=browserToolSchemas.fetch_url.parse(args);
      return [
        {...withIntent(requests[0]?.method==='POST'?'public-post':'public-get',JSON.stringify(requests)),
          endpointDigests:requests.map(request=>fingerprint(request.url))},
        publish(requests.map(request=>request.path)),
      ];
    }
    case 'fetch_generator': {
      const {generators}=browserToolSchemas.fetch_generator.parse(args);
      return [withIntent('public-get',JSON.stringify(generators)),publish(generators.flatMap(({slug,paths})=>paths
        ? paths.map(path=>'imports/'+slug+'/'+path) : ['imports/'+slug+'/']))];
    }
  }
}

export function deriveEffectPlan(input:{tool:string; args:Record<string,unknown>; target:string; epoch:number;
  permissions:readonly string[]; recoveryOnly?:true},fingerprint:(value:unknown)=>string,
  wireDigest?: (value:string)=>string,byteDigest?:(value:Uint8Array)=>string):EffectPlan {
  if(input.tool!=='workspace_status_verified'&&!Object.hasOwn(developmentToolArgs,input.tool))
    throw new ToolError('INVALID_INPUT','Unknown tool for effect planning.');
  const tool=input.tool as PlanTool|'batch';
  const batch=tool==='batch'?developmentToolArgs.batch.parse(input.args).actions:undefined;
  const actions=batch??[{tool:tool as PlanTool,args:input.args}];
  const permissions=admittedPermissions.parse([...new Set(input.permissions)].sort());
  const ceiling=new Set<string>(permissions);
  let publicationGroup:number|undefined;
  return {version:wireDigest?2:1,target:input.target,epoch:input.epoch,permissions,...(wireDigest?{previewIntentVersion:1 as const}:{}),
    ...(byteDigest?{filePublicationVersion:1 as const}:{}),
    actions:actions.map(({tool,args},index)=>{
      const permissions=tool==='workspace_status_verified'?['READ_SOURCE']:requiredPermissionsV2(tool,args);
      if(!permissions.every(permission=>ceiling.has(permission)))
        throw new ToolError('SCOPE_DENIED','The effect plan exceeds the admitted permission ceiling.');
      // The publisher collapses each contiguous batch mutation group into a
      // single publication. Paths remain associated with the original steps.
      publicationGroup=batch&&groupedMutation(tool)?publicationGroup??index:undefined;
      const executableArgs=batch&&groupedMutation(tool)?Object.fromEntries(Object.entries(args).filter(([key])=>key!=='base')):args;
      return {index,tool,argsDigest:fingerprint(args),permissions:permissions.slice().sort(),
        segments:input.recoveryOnly?[]:planSegments(tool,executableArgs,
          {target:input.target,stepIndex:batch?index:undefined},fingerprint,wireDigest,byteDigest),
        ...(publicationGroup===undefined?{}:{publicationGroup}),
      };
    }),
  };
}
