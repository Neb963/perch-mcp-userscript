export function acceptFixtureComputeStartup(message:unknown,receive:((event:MessageEvent)=>void)|null):boolean {
  const {type,runId}=message as {type?:string;runId?:string};
  if(type==='start'){
    receive?.({data:{type:'ready',runId}} as MessageEvent);
    return true;
  }
  return type==='startup-frame';
}
