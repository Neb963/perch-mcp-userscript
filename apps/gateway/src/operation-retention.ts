import {isTerminalViewportEffect,type EffectOperation} from '../../../packages/contracts/src/effect-policy.js';

export const operationSummaryMs=7*86_400_000;
export const operationResultMs=600_000;

interface RetainedOperation extends EffectOperation {
  createdAt:number;
  terminalNotified?:boolean;
  lateObservation?:unknown;
  lateEvidenceTracked?:true;
}

export function operationRetentionStart(op:RetainedOperation):number|null {
  if(!op.terminalAt||!op.terminalNotified)return null;
  const terminal=Math.max(op.createdAt,op.terminalAt);
  if(!['UNKNOWN','PARTIAL'].includes(op.phase))return terminal;
  const resolution=op.resolution as {resolvedByOperator?:unknown;timestamp?:unknown}|undefined;
  if(resolution?.resolvedByOperator===true&&typeof resolution.timestamp==='number'&&
      Number.isSafeInteger(resolution.timestamp)&&resolution.timestamp>0)
    return Math.max(terminal,resolution.timestamp);
  if(!op.resolution&&isTerminalViewportEffect(op)&&!op.lateEvidenceTracked&&op.lateObservation===undefined)return terminal;
  return null;
}
