// Test-only exact Grant authorization observation and SQL instrumentation.
// Never included in the release entrypoint.
export {default,Workspace} from './optimization-runtime.js';
import {Registry as MeasuredRegistry} from './optimization-runtime.js';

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
