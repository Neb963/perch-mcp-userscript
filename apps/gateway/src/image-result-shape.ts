import {ApiError} from './common.js';
export function object(value:unknown):value is Record<string,unknown>{
  return !!value&&typeof value==='object'&&!Array.isArray(value);
}
const TERMINAL=['SUCCEEDED','PARTIAL','UNKNOWN','REJECTED','CANCELLED'];
export interface BatchImageResults{
  summary:Record<string,unknown>;
  terminal:Record<string,unknown>;
  payload:Record<string,unknown>;
  steps:unknown[];
  captures:{stepIndex:number;imageIndex:number;result:Record<string,unknown>}[];
}
/** Inspect only the fixed v2 batch terminal and successful capture steps.
 * Never walk arbitrary result data looking for things resembling images. */
export function batchImageResults(value:unknown):BatchImageResults|null{
  if(!object(value)||value.tool!=='batch'||value.contractVersion!==2||
    !TERMINAL.includes(String(value.status))||!object(value.data)||!object(value.data.data))return null;
  const terminal=value.data,payload=terminal.data as Record<string,unknown>,steps=payload.steps;
  if(!Array.isArray(steps))return null;
  if(terminal.operationId!==value.operationId||terminal.status!==value.status||steps.length>32)
    throw new ApiError('INVALID_IMAGE','Batch image terminal identity is inconsistent.');
  const captures:BatchImageResults['captures']=[];
  let ordinal=0;
  for(let i=0;i<steps.length;i++){
    const step=steps[i];
    if(!object(step)||step.tool!=='capture_page_image')continue;
    const imageIndex=ordinal++;
    if(imageIndex>3||step.index!==i||step.stepId!==value.operationId+':'+i)
      throw new ApiError('INVALID_IMAGE','Batch capture step identity is invalid.');
    if(step.status!=='SUCCEEDED')continue;
    if(!object(step.result)||!Array.isArray(step.result.content)||step.result.content.length!==1)
      throw new ApiError('INVALID_IMAGE','Successful capture step lacks exact image content.');
    captures.push({stepIndex:i,imageIndex,result:step.result});
  }
  return {summary:value,terminal,payload,steps,captures};
}
export function replaceBatchImageResults(batch:BatchImageResults,results:Record<string,unknown>[]):unknown{
  if(results.length!==batch.captures.length)throw new ApiError('INVALID_IMAGE','Batch capture projection is incomplete.');
  const steps=batch.steps.slice();
  for(let i=0;i<results.length;i++){
    const index=batch.captures[i]!.stepIndex;
    steps[index]={...(steps[index] as Record<string,unknown>),result:results[i]};
  }
  return {...batch.summary,data:{...batch.terminal,data:{...batch.payload,steps}}};
}
export function hasBatchImageResults(value:unknown):boolean{
  // A malformed capture terminal must enter the strict hydration path so it
  // can be omitted rather than released as ordinary arbitrary JSON.
  if(!object(value)||value.tool!=='batch'||!object(value.data)||!object(value.data.data))return false;
  return Array.isArray(value.data.data.steps)&&value.data.data.steps.some(step=>object(step)&&
    step.tool==='capture_page_image'&&step.status==='SUCCEEDED');
}
