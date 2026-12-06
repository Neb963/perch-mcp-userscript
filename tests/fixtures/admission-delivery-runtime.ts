import worker, {Registry as ProductRegistry, Workspace as ProductWorkspace} from '../../apps/gateway/src/index.js';
import {SqlRecords} from '../../apps/gateway/src/sql.js';
import {OperationStore} from '../../apps/gateway/src/operation-store.js';
import type {Env} from '../../apps/gateway/src/common.js';
import type {DurableObjectState} from '@cloudflare/workers-types';

export default worker;
export class Registry extends ProductRegistry {
  private lastDispatch?:Record<string,unknown>;
  constructor(private fixtureState:DurableObjectState,env:Env){super(fixtureState,env);}
  async fetch(request:Request):Promise<Response>{
    const path=new URL(request.url).pathname;
    if(path==='/__fixture_dispatch_input')return Response.json(this.lastDispatch??null);
    if(path==='/__fixture_segment_history'){
      const {operationId}=await request.json() as {operationId:string};
      if(!/^[a-f0-9-]{36}$/.test(operationId))throw Error('Fixture needs an exact operation');
      const row=new SqlRecords(this.fixtureState.storage).get<{segments?:unknown;segmentActions?:unknown;
        segmentWindows?:unknown;actionCursor?:unknown}>('permit/'+operationId);
      return Response.json({exists:!!row,segments:row?.segments??[],actions:row?.segmentActions??[],
        windows:row?.segmentWindows??[],cursor:row?.actionCursor??null});
    }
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
    if(path==='/__fixture_retained_key_history'){
      const {operationId,oldWriter}=await request.json() as {operationId:string;oldWriter?:boolean};
      if(!/^[a-f0-9-]{36}$/.test(operationId))throw Error('Fixture needs an exact operation');
      const journal=new OperationStore(new SqlRecords(this.fixtureState.storage),'legacy');
      const key='operation/'+operationId,row=journal.get(key);
      if(!row?.terminalAt||!row.terminalNotified)throw Error('Fixture terminal is unavailable');
      if(oldWriter)journal.delete(key);
      else{
        const terminalAt=Date.now()-7*86_400_000-1;
        journal.put(key,{...row,createdAt:terminalAt-1,terminalAt});
      }
      return Response.json({ok:true});
    }
    if(path==='/__fixture_narrow_lease'){
      const {remaining}=await request.json() as {remaining:number};
      if(!Number.isSafeInteger(remaining)||remaining<1||remaining>5000)throw Error('Invalid fixture lease window');
      const db=new SqlRecords(this.fixtureState.storage);
      const expiresAt=db.transaction(()=>{
        const lease=db.get<Record<string,unknown>>('lease');
        if(!lease||typeof lease.expiresAt!=='number')throw Error('Fixture lease is unavailable');
        const expiry=Math.min(lease.expiresAt,Date.now()+remaining);
        db.put('lease',{...lease,expiresAt:expiry});
        return expiry;
      });
      return Response.json({expiresAt});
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
