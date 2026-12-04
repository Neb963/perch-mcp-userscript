/** Transient iframe CSS effects are not generator/provider mutations. */
export type EffectRisk='READ_ONLY'|'TRANSIENT_VIEWPORT'|'MUTATION';
export interface EffectOperation {
  tool:unknown;phase:unknown;terminalAt?:number|null;terminal?:true;resolution?:unknown;effectRisk?:unknown;
}
export function isEffectRisk(value:unknown):value is EffectRisk {
  return value==='READ_ONLY'||value==='TRANSIENT_VIEWPORT'||value==='MUTATION';
}
function uncertain(phase:unknown):boolean {return phase==='UNKNOWN'||phase==='PARTIAL';}
/** A terminal viewport PARTIAL/UNKNOWN still retains its historical error. */
export function isTerminalViewportEffect(o:EffectOperation):boolean {
  return o.tool==='set_viewport_size'&&uncertain(o.phase)&&
    (o.terminal===true||typeof o.terminalAt==='number'&&Number.isFinite(o.terminalAt)&&o.terminalAt>0);
}
/** An in-flight viewport operation still fences a new document. */
export function blocksNewLease(o:EffectOperation):boolean {
  if(o.resolution)return false;
  if(o.phase==='DISPATCHED'||o.phase==='RUNNING')return true;
  return blocksNewMutation(o);
}
export function blocksNewMutation(o:EffectOperation):boolean {
  return !o.resolution&&uncertain(o.phase)&&o.effectRisk!=='READ_ONLY'&&o.effectRisk!=='TRANSIENT_VIEWPORT'&&
    (o.effectRisk==='MUTATION'||!isTerminalViewportEffect(o));
}
/** Use the same terminal classifier when reserving space before exposure. */
export function mayCreateHold(o:{tool:string;effectRisk?:unknown}):boolean {
  return blocksNewMutation({tool:o.tool,effectRisk:o.effectRisk,phase:'UNKNOWN',terminal:true});
}
export function activityBlocksMutation(event:Record<string,unknown>):boolean {
  return blocksNewMutation({tool:event.tool,phase:event.phase,effectRisk:event.effectRisk,resolution:event.resolution,terminal:true});
}
/** page_eval and all other mutating calls retain the conservative writer guard. */
export function requiresGeneratorReservation(tool:string,mutating:boolean):boolean {
  return mutating && tool!=='set_viewport_size';
}
