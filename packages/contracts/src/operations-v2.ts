import { z } from 'zod/v4';
import { encodeTarget, targetV2Schema, v2Permissions } from './target.js';
export {targetV2Schema} from './target.js';
import { ToolError } from './errors.js';
import {isCanonicalUuid} from './uuid.js';

export const maxNewOperationAgeMs = 15 * 60 * 1000;
export const maxFutureOperationMs = 60 * 1000;
const keyPattern = /^k2\.(0|[1-9][0-9]{0,15})\.([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/;
export function issuedAt(key: string): number {
  const match = keyPattern.exec(key);
  const time = Number(match?.[1]);
  if (!match || !Number.isSafeInteger(time) || match[0] !== key)
    throw new ToolError('INVALID_INPUT', 'A canonical operationKey is required.');
  return time;
}
export const operationKeySchema = z.string().max(56).regex(keyPattern).refine((key) => {
  try { issuedAt(key); return true; } catch { return false; }
});
export const deliveryFields = {
  target: targetV2Schema,
  waitMs: z.number().int().min(0).max(10_000).optional(),
};
const protocolUuid=z.string().uuid().refine(value=>isCanonicalUuid(value));
const locate = {operationId: protocolUuid.optional(), operationKey: operationKeySchema.optional()};
export const operationStatusV2Schema = z.strictObject({...deliveryFields, ...locate})
  .refine((args) => (args.operationId !== undefined) !== (args.operationKey !== undefined));
export const cancelOperationV2Schema = z.strictObject({target: targetV2Schema, ...locate})
  .refine((args) => (args.operationId !== undefined) !== (args.operationKey !== undefined));

const opaqueId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const generation = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
export const browserEnvelopeV2 = z.strictObject({
  version: z.literal(2),
  target: targetV2Schema,
  workspaceId: opaqueId,
  bindingRevision: generation,
  assignmentGeneration: generation,
  bindingGeneration: generation,
  connectorId: opaqueId,
  grantId: opaqueId,
  epoch: generation,
  tabInstanceId: opaqueId,
  operationId: opaqueId,
  operationKey: operationKeySchema,
  transferRecoveryOnly: z.literal(true).optional(),
  previewIntentVersion:z.literal(1).optional(),
  filePublicationVersion:z.literal(1).optional(),
  resultPublicationVersion:z.literal(1).optional(),
  policyRevision: generation,
  permissionRevision: generation,
  deadlineMs: generation,
  tool: z.string().min(1).max(100),
  args: z.record(z.string(), z.unknown()),
  permissions: z.array(z.enum(v2Permissions)).max(v2Permissions.length),
  traceId: opaqueId,
});
export type BrowserEnvelopeV2 = z.infer<typeof browserEnvelopeV2>;
export const completionReceiptPath='/api/v1/tab/completion';
export const completionLifetimeMs=24*60*60*1000;
const completionDigest=z.string().regex(/^[a-f0-9]{64}$/);
export const completionRegistrationSchema=z.strictObject({
  credentialDigest:completionDigest,
  documentDigest:completionDigest,
  intentDigest:z.string().regex(/^v2:[a-f0-9]{64}$/),
});
export type CompletionRegistration=z.infer<typeof completionRegistrationSchema>;
export const completionReceiptRequestSchema=completionRegistrationSchema.omit({credentialDigest:true}).extend({
  workspaceId:opaqueId,epoch:generation.min(1),tabInstanceId:opaqueId,operationId:protocolUuid,
  phase:z.enum(['SUCCEEDED','REJECTED','UNKNOWN','PARTIAL','CANCELLED']),
  result:z.unknown(),
});
export const segmentKindSchema=z.enum(['read-view','source-publication','preview-effect','public-get','public-post','save','capture']);
export const segmentRequestSchema = z.strictObject({
  sequence: z.number().int().min(0).max(127),
  kind: segmentKindSchema,
  digest: z.string().regex(/^[a-f0-9]{64}$/),
});
export type SegmentRequest = z.infer<typeof segmentRequestSchema>;
export const MAX_SEGMENT_LIFETIME_MS=5000;
export const segmentWindowSchema=z.strictObject({issuedAt:generation.min(1),expiresAt:generation.min(1)})
  .refine(({issuedAt,expiresAt})=>expiresAt>issuedAt&&expiresAt-issuedAt<=MAX_SEGMENT_LIFETIME_MS);
export type SegmentWindow=z.infer<typeof segmentWindowSchema>;
export const rootPublicationClaimSchema=z.strictObject({operationId:protocolUuid,
  segment:segmentRequestSchema.extend({kind:z.literal('source-publication')}),window:segmentWindowSchema});
export type RootPublicationClaim=z.infer<typeof rootPublicationClaimSchema>;

/** Preserve the original wire encoding shared by admission and both browser authorities. */
export function readViewPermitPayload(target:string,access:unknown,modules:readonly unknown[],stepIndex?:number):string {
  return JSON.stringify([target,access,modules,...(stepIndex===undefined?[]:[stepIndex])]);
}

/** Fixed internal acquisition proof; not a public MCP tool. Empty Draft IDs are valid. */
export const captureScopeSchema = z.strictObject({
  target:targetV2Schema, workspaceId:opaqueId, connectorId:opaqueId, grantId:opaqueId,
  assignmentGeneration:generation,bindingGeneration:generation,bindingRevision:generation,
  permissionRevision:generation,policyRevision:generation,epoch:generation.min(1),
  tabInstanceId:opaqueId,operationId:opaqueId,generatorId:z.string().min(1).max(512),
  draftId:z.string().max(512),sourceRevision:z.string().min(1).max(512),
  previewRevision:z.string().min(1).max(512),previewEpoch:generation,deadlineMs:generation,
}).superRefine((s,ctx)=>{
  if(s.target!==encodeTarget(s)||s.sourceRevision!==s.previewRevision)
    ctx.addIssue({code:'custom',message:'Capture scope does not identify the current preview.'});
});
export type CaptureScope = z.infer<typeof captureScopeSchema>;
const captureFlightSchema=z.strictObject({id:protocolUuid,sequence:z.number().int().min(0).max(127),
  phase:z.enum(['claim','verify'])});
const captureIntentSchema=z.strictObject({scope:captureScopeSchema,maxDimension:z.union([z.literal(1024),z.literal(2048)])});
export const captureProofSchema=captureIntentSchema.extend({flight:captureFlightSchema.optional()});
export type CaptureProof = z.infer<typeof captureProofSchema>;
/** Bind the consumed segment to the actual original operation and revision,
 * not a generic capture privilege. The local deadline can only narrow the
 * independently verified operation deadline and is validated separately. */
export function capturePermitPayload(s:Omit<CaptureScope,'deadlineMs'>,maxDimension:1024|2048):string {
  return JSON.stringify([s.target,s.workspaceId,s.connectorId,s.grantId,s.assignmentGeneration,
    s.bindingGeneration,s.bindingRevision,s.permissionRevision,s.policyRevision,s.epoch,
    s.tabInstanceId,s.operationId,s.generatorId,s.draftId,s.sourceRevision,s.previewRevision,s.previewEpoch,maxDimension]);
}

const stagedWriteSchema=z.tuple([z.string().min(1).max(512),z.string().regex(/^[a-f0-9]{64}$/).nullable()]);
const resultPublicationSchema=z.strictObject({writes:z.array(z.tuple([
  z.string().min(1).max(512),z.string().regex(/^[a-f0-9]{64}$/),
])).min(1).max(1024),archives:z.array(z.tuple([
  z.string().regex(/^[a-z0-9][a-z0-9-]{0,119}$/),z.string().regex(/^[a-f0-9]{64}$/),
])).min(1).max(8).optional()});
export const previewIntentSchema=z.strictObject({intentDigest:z.string().regex(/^[a-f0-9]{64}$/),
  invocationDigest:z.string().regex(/^[a-f0-9]{64}$/),sourceRevision:z.string().min(1).max(512),previewEpoch:generation});
const filePublicationSchema=z.strictObject({writes:z.array(stagedWriteSchema).min(1).max(4096),
  expectedSourceRevision:z.string().regex(/^[a-f0-9]{64}$/).optional(),
  expectedLocalRevision:z.string().regex(/^(?:0|[1-9][0-9]{0,15}):[a-f0-9]{64}$/),transferId:protocolUuid.optional()});
export const segmentActionSchema=z.strictObject({
  index:z.number().int().min(0).max(31),
  capture:captureIntentSchema.optional(),
  publication:z.strictObject({writes:z.array(stagedWriteSchema).min(1).max(64)}).optional(),
  preview:previewIntentSchema.optional(),
  filePublication:filePublicationSchema.optional(),
  resultPublication:resultPublicationSchema.optional(),
});
export type SegmentAction=z.infer<typeof segmentActionSchema>;
export type StagedPublication=NonNullable<SegmentAction['publication']>;
export type FilePublication=z.infer<typeof filePublicationSchema>;
export type ResultPublication=z.infer<typeof resultPublicationSchema>;
export const stagedPublicationSealSchema=z.strictObject({actionIndex:z.number().int().min(0).max(31),
  planDigest:z.string().regex(/^v2:[a-f0-9]{64}$/),stageSeal:z.string().regex(/^v2:[a-f0-9]{64}$/)});
export type StagedPublicationSeal=z.infer<typeof stagedPublicationSealSchema>;

export type PreviewIntent=z.infer<typeof previewIntentSchema>;
/** Bind the admitted command and observed native invocation to one operation and action. */
export function previewEffectExecutionPayload(scope:{target:string;operationId:string},index:number,preview:PreviewIntent):string {
  return JSON.stringify(['preview-execution-v1',scope.target,scope.operationId,index,preview.intentDigest,
    preview.invocationDigest,preview.sourceRevision,preview.previewEpoch]);
}

/** Seal the operation's staged byte digests independently of its legacy intent digest. */
export function stagedPublicationPayload(input:{planDigest:string;target:string;operationId:string},
  segment:SegmentRequest,action:SegmentAction):unknown {
  if(action.resultPublication)return ['result-publication-v1',input.planDigest,input.target,input.operationId,
    segment.sequence,segment.digest,action.index,action.resultPublication.writes,action.resultPublication.archives??null];
  if(action.filePublication)return ['file-publication-v1',input.planDigest,input.target,input.operationId,
    segment.sequence,segment.digest,action.index,action.filePublication.expectedSourceRevision??null,
    action.filePublication.expectedLocalRevision,action.filePublication.transferId??null,action.filePublication.writes];
  return ['staged-publication-v1',input.planDigest,input.target,input.operationId,segment.sequence,
    segment.digest,action.index,action.publication?.writes];
}

export function filePublicationPayload(tool:string,publication:FilePublication):string {
  return JSON.stringify([tool,publication.expectedSourceRevision??null,publication.expectedLocalRevision,publication.writes]);
}
