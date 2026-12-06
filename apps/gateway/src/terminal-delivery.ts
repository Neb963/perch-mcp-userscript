import { ApiError } from './common.js';
import { MAX_PENDING_WORKSPACE_TERMINALS } from './operation-limits.js';
import { versionedReceiptDigest } from './operation-store.js';
import type { SqlRecords } from './sql.js';

type Interval = [first:number,last:number];
type Frontier = { through:number; intervals:Interval[] };
export type TerminalDeliveryAcceptance = { sequence:number; digest:string };

export function terminalDeliverySequence(value:unknown):number {
  if(typeof value!=='number'||!Number.isSafeInteger(value)||value<1)
    throw new ApiError('INVALID_INPUT','An exact terminal delivery sequence is required.');
  return value;
}

export function terminalDeliveryDigest(notice:Record<string,unknown>):string {
  // An owner resolution can arrive while a terminal receipt is in flight.
  // It is a separate Registry transaction and does not replace the receipt.
  const {resolution:_,...original}=notice;
  return versionedReceiptDigest(original);
}

export function terminalAcceptanceMatches(value:unknown,expected:TerminalDeliveryAcceptance):boolean {
  if(!value||typeof value!=='object')return false;
  const actual=value as Partial<TerminalDeliveryAcceptance>;
  return actual.sequence===expected.sequence&&actual.digest===expected.digest;
}

export function terminalFrontier(db:SqlRecords,workspaceId:string):Frontier {
  const frontier=db.get<Frontier>('terminal-frontier/v1/'+workspaceId,{through:0,intervals:[]});
  if(!frontier||!Number.isSafeInteger(frontier.through)||frontier.through<0||
    !Array.isArray(frontier.intervals)||frontier.intervals.length>MAX_PENDING_WORKSPACE_TERMINALS+1)
    throw new Error('SQLITE_RECORD_CORRUPT');
  let end=frontier.through;
  for(const interval of frontier.intervals){
    if(!Array.isArray(interval)||interval.length!==2||!interval.every(Number.isSafeInteger)||
      interval[0]-end<2||interval[1]<interval[0])throw new Error('SQLITE_RECORD_CORRUPT');
    end=interval[1];
  }
  return frontier;
}

export function terminalSequenceSettled(frontier:Frontier,sequence:number):boolean {
  return sequence<=frontier.through||frontier.intervals.some(([first,last])=>sequence>=first&&sequence<=last);
}

export function acknowledgeTerminalSequence(db:SqlRecords,workspaceId:string,sequence:number):void {
  const frontier=terminalFrontier(db,workspaceId);
  if(terminalSequenceSettled(frontier,sequence))return;
  const intervals:Interval[]=[];
  let first=sequence,last=sequence,inserted=false;
  for(const interval of frontier.intervals){
    if(interval[1]<first-1){intervals.push(interval);continue;}
    if(interval[0]-last>1){
      if(!inserted){intervals.push([first,last]);inserted=true;}
      intervals.push(interval);
      continue;
    }
    first=Math.min(first,interval[0]);
    last=Math.max(last,interval[1]);
  }
  if(!inserted)intervals.push([first,last]);
  const firstInterval=intervals[0];
  if(firstInterval&&firstInterval[0]-frontier.through===1){
    frontier.through=firstInterval[1];
    intervals.shift();
  }
  if(intervals.length>MAX_PENDING_WORKSPACE_TERMINALS+1)
    throw new ApiError('TERMINAL_RECONCILIATION_REQUIRED','Outstanding terminal delivery requires reconciliation.',409);
  db.put('terminal-frontier/v1/'+workspaceId,{through:frontier.through,intervals});
}
