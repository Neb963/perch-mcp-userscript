// Test-only exact Grant authorization observation and SQL instrumentation.
// Never included in the release entrypoint.
export {default} from './optimization-runtime.js';
import {Registry as MeasuredRegistry,Workspace as MeasuredWorkspace} from './optimization-runtime.js';
import type {DeliveryWaiters} from '../../apps/gateway/src/delivery-wait.js';

export class Workspace extends MeasuredWorkspace {
  async fetch(request:Request):Promise<Response> {
    if(new URL(request.url).pathname==='/__fixture_delivery_observer') {
      const {operationId}=await request.json() as {operationId:string};
      // Test-only snapshot of the actual runtime; no deployed diagnostic route.
      const {deliveryWaiters,operations}=this as unknown as {
        deliveryWaiters:DeliveryWaiters;
        operations:{get(key:string):{deadlineMs:number;phase:string;cancelRequested?:boolean}|undefined};
      };
      const op=operations.get('operation/'+operationId);
      return Response.json({count:deliveryWaiters.size,deadlineMs:op?.deadlineMs,
        phase:op?.phase,cancelRequested:!!op?.cancelRequested});
    }
    return super.fetch(request);
  }
}

export class Registry extends MeasuredRegistry {
  private readonly resultAuthorizations = new Map<string,number>();
  async fetch(request:Request):Promise<Response> {
    const path = new URL(request.url).pathname;
    if (path === '/__fixture_delivery_authorizations') {
      const {grantId} = await request.json() as {grantId:string};
      return Response.json({count:this.resultAuthorizations.get(grantId)??0});
    }
    if (path !== '/internal/authorize') return super.fetch(request);
    const body = await request.clone().json() as {resultAccess?:boolean;props?:{grantId?:string}};
    const response = await super.fetch(request);
    const grantId = body.props?.grantId;
    if (response.ok && body.resultAccess === true && typeof grantId === 'string')
      this.resultAuthorizations.set(grantId,(this.resultAuthorizations.get(grantId)??0)+1);
    return response;
  }
}
