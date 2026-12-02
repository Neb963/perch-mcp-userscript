import worker, {Registry as ProductRegistry, Workspace as ProductWorkspace} from '../../apps/gateway/src/index.js';
import {SqlRecords} from '../../apps/gateway/src/sql.js';
import {OperationStore} from '../../apps/gateway/src/operation-store.js';
import type {Env} from '../../apps/gateway/src/common.js';
import type {DurableObjectState} from '@cloudflare/workers-types';

export default worker;
export class Registry extends ProductRegistry {
  private lastDispatch?:Record<string,unknown>;
  async fetch(request:Request):Promise<Response>{
    const path=new URL(request.url).pathname;
    if(path==='/__fixture_dispatch_input')return Response.json(this.lastDispatch??null);
    if(path==='/internal/dispatch')this.lastDispatch=await request.clone().json() as Record<string,unknown>;
    return super.fetch(request);
  }
}
export class Workspace extends ProductWorkspace {
  private loseNextAdmission=false;
  constructor(private fixtureState:DurableObjectState,env:Env){super(fixtureState,env);}
  async fetch(request:Request):Promise<Response>{
    const path=new URL(request.url).pathname;
    if(path==='/__fixture_lose_admission'){
      this.loseNextAdmission=true;
      return Response.json({ready:true});
    }
    if(path==='/__fixture_age_result'){
      const {operationId}=await request.json() as {operationId:string};
      const journal=new OperationStore(new SqlRecords(this.fixtureState.storage),'legacy');
      const key='operation/'+operationId;
      const row=journal.get(key);
      if(!row?.terminalAt)throw Error('Fixture terminal is unavailable');
      journal.put(key,{...row,terminalAt:Date.now()-600_001});
      return Response.json({ok:true});
    }
    if(path==='/__fixture_operation_plan'){
      const {operationId}=await request.json() as {operationId:string};
      if(!/^[a-f0-9-]{36}$/.test(operationId))throw Error('Fixture needs an exact operation');
      const journal=new OperationStore(new SqlRecords(this.fixtureState.storage),'legacy');
      const row=journal.get('operation/'+operationId) as {effectPlan?:unknown;effectPlanDigest?:unknown}|undefined;
      return Response.json({effectPlan:row?.effectPlan,effectPlanDigest:row?.effectPlanDigest});
    }
    const response=await super.fetch(request);
    if(path==='/internal/admit'&&this.loseNextAdmission){
      this.loseNextAdmission=false;
      if(!response.ok)throw Error('Fixture admission did not commit');
      // Drop the successful internal acknowledgement after the actual
      // Workspace transaction. The first public caller sees no commit reply.
      return new Response('Fixture lost acknowledgement',{status:502});
    }
    return response;
  }
}
