import { z } from 'zod';
import { z as z4 } from 'zod/v4';
import { ToolError } from './errors.js';

export const v2Permissions = [
  'READ_SOURCE', 'WRITE_SOURCE', 'PREVIEW_CONTROL', 'PREVIEW_EXECUTE',
  'COMPUTE', 'FETCH_PUBLIC', 'FETCH_POST', 'CAPTURE_PREVIEW', 'SAVE',
] as const;
export type V2Permission = typeof v2Permissions[number];
export const v2DefaultPermissions = v2Permissions.slice(0, 3);
/** Explicit operator choice; never apply to existing consent or implicit defaults. */
export const developmentProfilePermissions = ['READ_SOURCE','WRITE_SOURCE','PREVIEW_CONTROL','COMPUTE','CAPTURE_PREVIEW'] as const satisfies readonly V2Permission[];

/** Fixed, non-authoritative heartbeat evidence. No source, tokens, paths or
 * user-controlled diagnostic messages cross this interface. READY describes
 * an observed capability, never an operation permit or fresh source digest. */
const observedAvailability=z.enum(['READY','NOT_SUPPORTED','UNQUALIFIED','TEMPORARY_FAILURE']);
export const capabilityObservationSchema=z.strictObject({
  sourceRead:observedAvailability,sourceWrite:observedAvailability,preview:observedAvailability,
  capture:observedAvailability,compute:observedAvailability,save:observedAvailability,
});
export type CapabilityObservation=z.infer<typeof capabilityObservationSchema>;

const opaqueId = /^[A-Za-z0-9_-]{1,128}$/;
const targetPattern = /^w2\.([A-Za-z0-9_-]{1,128})\.(0|[1-9][0-9]{0,15})\.(0|[1-9][0-9]{0,15})$/;

export interface Target {
  workspaceId: string;
  assignmentGeneration: number;
  bindingGeneration: number;
}

export function validGeneration(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

export function encodeTarget(target: Target): string {
  const { workspaceId, assignmentGeneration, bindingGeneration } = target;
  if (!opaqueId.test(workspaceId) || !validGeneration(assignmentGeneration) || !validGeneration(bindingGeneration))
    throw new ToolError('INVALID_INPUT', 'Invalid Workspace Target.');
  return `w2.${workspaceId}.${assignmentGeneration}.${bindingGeneration}`;
}

export function parseTarget(value: unknown): Target {
  if (typeof value !== 'string' || value.length > 180)
    throw new ToolError('INVALID_INPUT', 'A canonical Workspace Target is required.');
  const match = targetPattern.exec(value);
  if (!match)
    throw new ToolError('INVALID_INPUT', 'Invalid Workspace Target.');
  const result = {
    workspaceId: match[1]!,
    assignmentGeneration: Number(match[2]),
    bindingGeneration: Number(match[3]),
  };
  if (encodeTarget(result) !== value)
    throw new ToolError('INVALID_INPUT', 'Invalid Workspace Target.');
  return result;
}

export function nextGeneration(current: number): number {
  if (!validGeneration(current) || current === Number.MAX_SAFE_INTEGER)
    throw new ToolError('LIMIT_EXCEEDED', 'Workspace generation cannot advance.');
  return current + 1;
}

export const targetV2Schema=z4.string().max(180).refine(value=>{
  try {return encodeTarget(parseTarget(value))===value;}catch{return false;}
});

export const workspaceStatusV2Schema=z4.union([
  z4.strictObject({limit:z4.number().int().min(1).max(100).optional(),cursor:z4.string().min(1).max(300).optional()}),
  z4.strictObject({target:targetV2Schema.regex(targetPattern),detail:z4.boolean().optional(),verifySource:z4.boolean().optional()}),
]);
