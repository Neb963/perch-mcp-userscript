import { LEGACY_ACCESS_TOKEN_TTL_SECONDS, LEGACY_CONSENT_TTL_SECONDS, persistentAccessTokenTTL } from './oauth-lifetime.js';
import { inspectDevelopmentCall } from './mcp-scope.js';
import { discoveryInputSchema,branchGuidance } from './tool-catalog-compat.js';
import { inspectWireBody,wireNeedsBody,oauthSdkReason } from './wire-diagnostics.js';
import { developmentToolDefinitions, hasEffectV2, parseDevelopmentCall, requiredPermissionsV2,
  type developmentToolArgs } from '../../../packages/contracts/src/development-v2.js';
import { parseTarget } from '../../../packages/contracts/src/target.js';
import {completionReceiptPath,completionReceiptRequestSchema} from '../../../packages/contracts/src/operations-v2.js';
import {isCanonicalUuid} from '../../../packages/contracts/src/uuid.js';
import { pollWaitMs, paceIdlePoll } from "./poll-pacing.js";
import { versionedReceiptDigest } from './operation-store.js';
import { validatePushUpgrade } from './push-notifications.js';
import {validateIngress,IngressAdmission,OAuthAuditAdmission} from './ingress.js';
import { projectMcpImages, type McpImageBlock } from "./mcp-media.js";
import { incident, reportIncident, probeRegistryHealth } from "./incident.js";
import {
  OAuthAuthorizationServer,
  OAuthResourceServer,
  AuthorizationError,
  OAuthError,
  authorizationErrorRedirect,
  perchOAuthLifecyclePatchVersion,
  type AuthRequest,
  type PerchOAuthGrantEvent,
} from "@cloudflare/workers-oauth-provider";
import {
  Server,
  WebStandardStreamableHTTPServerTransport,
  createMcpHandler,
  isLegacyRequest,
  type Tool,
} from "@modelcontextprotocol/server";
import { CfWorkerJsonSchemaValidator } from "@modelcontextprotocol/server/validators/cf-worker";
import { ToolError } from "../../../packages/contracts/src/errors.js";
import {
  ApiError,
  bearer,
  MAX_BODY,
  VERSION,
  gatewayBuildIdentity,
  errorResponse,
  id,
  json,
  omitDevelopmentResult,
  origin,
  parseBody,
  registry,
  rpc,
  workspace,
  type Env,
} from "./common.js";
import type { AuthProps, WorkspaceRecord, AgentRecord } from "./registry.js";
import type { ExecutionContext, ScheduledController } from "@cloudflare/workers-types";
export { Registry } from "./registry.js";
export { Workspace } from "./workspace.js";
interface Configuration {
  issuer: string | null;
  paired: boolean;
  resources: string[];
  assignmentContractVersion: 1|2;
}
function firefoxExtensionOrigin(value:string):boolean{
  return value.startsWith('moz-extension://')&&isCanonicalUuid(value.slice('moz-extension://'.length));
}
function firefoxBackgroundIngress(request:Request,url:URL):boolean{
  if(request.method==='OPTIONS'||request.headers.get('X-Perch-Firefox-Control')!=='1'||
      !firefoxExtensionOrigin(request.headers.get('origin')??''))return false;
  if(request.method==='GET'&&(url.pathname==='/live'||url.pathname==='/health'))return true;
  return url.pathname.startsWith('/api/v1/admin/')||url.pathname.startsWith('/api/v1/tab/');
}
/**
 * Privileged installation routes remain Perchance-origin-only.
 *
 * OAuth discovery, registration, authorization and token exchange (and MCP
 * resource requests) are intentionally cross-origin protocols. ChatGPT web
 * clients can send Origin: https://chatgpt.com. That origin is not an
 * authorization credential: OAuth PKCE, Grant checks and bearer validation
 * remain authoritative. Allow the known client origins on public endpoints
 * only, not on admin/tab/approval management routes.
 */
export function allowedOrigin(
  request: Request,
  env: Env,
  issuer?: string | null,
): boolean {
  const o = request.headers.get("origin");
  const url=new URL(request.url), pathname=url.pathname;
  if(pathname==='/authorize/complete'){
    if(o===url.origin)return true;
    return (!o||o==='null')&&request.headers.get('sec-fetch-site')!=='cross-site';
  }
  if (!o) return true;
  // The packaged background has Firefox host access. Gateway credentials,
  // native lease proofs and bootstrap/recovery secrets still authorize each action.
  if(firefoxBackgroundIngress(request,url))return true;
  if (
    o === "https://perchance.org" ||
    o === issuer ||
    o === url.origin ||
    (env.ALLOWED_ORIGINS ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
      .includes(o)
  ) return true;
  // A privileged Firefox background request can carry an opaque or
  // installation-specific Origin. These endpoints are non-renewing and
  // independently authenticate the exact XPI lease; Origin is not proof.
  // Do not extend this exception to admin, claim, heartbeat or native effects.
  if ((pathname === "/api/v1/tab/storage-scope" || pathname === "/api/v1/tab/release") &&
      request.method === "POST" &&
      (o === "null" || firefoxExtensionOrigin(o))) {
    return /^Bearer [^\s]+$/i.test(request.headers.get("authorization") ?? "");
  }
  const publicProtocolPath =
    pathname === "/authorize" ||
    pathname === "/register" ||
    pathname === "/token" ||
    pathname === "/revoke" ||
    pathname.startsWith("/.well-known/") ||
    /^\/mcp\/[a-zA-Z0-9_-]+$/.test(pathname);
  return publicProtocolPath &&
    (o === "https://chatgpt.com" || o === "https://chat.openai.com");
}
function cors(
  response: Response,
  request: Request,
  env: Env,
  issuer?: string | null,
): Response {
  // A reconstructed Response discards workerd's socket attachment.
  if(response.status===101)return response;
  const o = request.headers.get("origin");
  const headers = new Headers(response.headers);
  const url=new URL(request.url);
  if(url.pathname==='/authorize/complete'||firefoxBackgroundIngress(request,url)){
    for(const name of [...headers.keys()])if(name.startsWith('access-control-'))headers.delete(name);
  }else if (o && o !== "null" && allowedOrigin(request, env, issuer)) {
    headers.set("Access-Control-Allow-Origin", o);
    headers.set("Vary", "Origin");
    headers.set(
      "Access-Control-Allow-Headers",
      "Authorization, Content-Type, Idempotency-Key, MCP-Protocol-Version, MCP-Session-Id, Mcp-Method, Mcp-Name",
    );
    headers.set(
      "Access-Control-Allow-Methods",
      "GET, POST, PATCH, PUT, DELETE, OPTIONS",
    );
    headers.set(
      "Access-Control-Expose-Headers",
      headers.has('Retry-After')?'WWW-Authenticate, MCP-Session-Id, Retry-After':'WWW-Authenticate, MCP-Session-Id',
    );
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
function escape(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}
function html(body: string, formPost = false, redirectUri?:string): Response {
  // Form-action also applies to redirects in some browsers. Permit only the
  // SDK-validated registered callback origin, never arbitrary destinations.
  let callbackOrigin="";
  if(formPost&&redirectUri){
    try{
      const target=new URL(redirectUri);
      if(target.protocol==="https:"||(target.protocol==="http:"&&["localhost","127.0.0.1","[::1]"].includes(target.hostname)))
        callbackOrigin=" "+target.origin;
    }catch{/* Keep same-origin-only policy. */}
  }
  return new Response(
    '<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Perch MCP authorization</title><style>body{font:16px system-ui;max-width:48rem;margin:3rem auto;padding:1rem}code{font-weight:bold}dt{font-weight:bold}dd{overflow-wrap:anywhere}button,a{padding:.5rem}</style><main>' +
      body +
      "</main></html>",
    {
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "Content-Security-Policy":
          "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'"+callbackOrigin+"; base-uri 'none'; frame-ancestors 'none'",
        // origin transmits neither the authorization query nor its handle,
        // and prevents null Origin on same-origin form navigation.
        "Referrer-Policy": formPost ? "origin" : "no-referrer",
        "X-Content-Type-Options": "nosniff",
      },
    },
  );
}
/** Never cache authorization codes and never persist the callback URL in diagnostics. */
function callbackRedirect(url: string): Response {
  return new Response(null, {
    status: 302,
    headers: {
      Location: url,
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
      "X-Perch-OAuth-Outcome": "CALLBACK_REDIRECT_ISSUED",
    },
  });
}
function retryCompletionForm(id: string, handle: string, title: string, redirectUri?:string): Response {
  return html(
    "<h1>" + title + "</h1><p>Authorization is still processing. This retry checks the same request; it does not create another Grant or authorization code.</p>" +
      '<form method="POST" action="/authorize/complete"><input type="hidden" name="id" value="' +
      escape(id) + '"><input type="hidden" name="handle" value="' + escape(handle) +
      '"><button type="submit">Check completion again</button></form>',
    true,redirectUri,
  );
}
function callbackAlreadySubmitted(exchangeStarted:boolean): Response {
  // A second browser completion request cannot distinguish lost delivery
  // from a redirect already in flight. Reissuing the code can revoke tokens.
  const page=html('<h1>Authorization already submitted</h1><p>'+
    (exchangeStarted?'The client began exchanging the one-time authorization code.':'The one-time callback was already issued.')+
    ' Return to the original client tab. If it did not open or reports an error, start a fresh authorization from that client. Do not reopen the previous callback.</p>');
  const headers=new Headers(page.headers);
  headers.set("X-Perch-OAuth-Outcome","CALLBACK_ALREADY_SUBMITTED");
  return new Response(page.body,{status:page.status,headers});
}
function oauthServer(config: Configuration, env: Env, audit:{oauthReason?:string}) {
  if(perchOAuthLifecyclePatchVersion!==2)
    throw new ApiError('INCOMPATIBLE_VERSION','The pinned OAuth lifecycle adapter is unavailable.',503);
  if(config.assignmentContractVersion!==1&&config.assignmentContractVersion!==2)
    throw new ApiError('INCOMPATIBLE_VERSION','Persisted OAuth contract is unavailable.',503);
  const persistent = config.assignmentContractVersion === 2;
  const accessTokenTTL = persistent ? persistentAccessTokenTTL(env.OAUTH_ACCESS_TOKEN_TTL_SECONDS) : LEGACY_ACCESS_TOKEN_TTL_SECONDS;
  if (!config.issuer)
    throw new ApiError(
      "SETUP_REQUIRED",
      "Pair the gateway before connector configuration.",
      503,
    );
  const lifecycleFields=(event:PerchOAuthGrantEvent<Env>)=>({
    userId:event.userId,sdkGrantId:event.sdkGrantId,registryGrantId:event.registryGrantId,clientId:event.clientId,
  });
  const lifecycle=async(path:string,event:PerchOAuthGrantEvent<Env>,extra:Record<string,unknown>={})=>{
    try { await rpc(registry(event.env),path,{...lifecycleFields(event),...extra}); }
    catch(error){
      if(path==='/internal/oauth/exchange-seal'&&error instanceof ApiError&&error.code==='REVOKED')
        throw new OAuthError('invalid_grant',{description:'The original Grant was invalidated.'});
      throw new OAuthError('temporarily_unavailable',{statusCode:503,
        description:'The original Grant could not record the OAuth lifecycle transition.'});
    }
  };
  return new OAuthAuthorizationServer<Env>({
    issuer: config.issuer,
    resources: config.resources.length
      ? config.resources
      : [config.issuer + "/mcp/unassigned"],
    authorizeEndpoint: "/authorize",
    tokenEndpoint: "/token",
    clientRegistrationEndpoint: "/register",
    scopesSupported: ["mcp", "offline_access"],
    accessTokenTTL,
    refreshTokenTTL: persistent ? undefined : LEGACY_CONSENT_TTL_SECONDS,
    ...(persistent ? { clientRegistrationTTL: undefined } : {}),
    clientIdMetadataDocumentEnabled: true,
    clientIdMetadataDocumentFallback: false,
    perchTokenPersisted:event=>lifecycle('/internal/oauth/exchange-seal',event,{
      generation:event.generation,grantType:event.grantType,
    }),
    perchBeforeGrantRevocation:event=>lifecycle('/internal/oauth/revoke-before',event,{cause:event.cause}),
    perchAfterGrantRevocation:event=>lifecycle('/internal/oauth/revoke-after',event),
    tokenExchangeCallback: async (options) => {
      try {
        const authority=await rpc<{contractVersion:1|2;consentExpiresAt:number|null}>(registry(options.env), "/internal/oauth/token-authorize", {
          props: options.props,
          agentId: options.props.agentId,
          authenticatedClientId:options.clientId,sdkGrantId:options.grantId,sdkUserId:options.userId,
          permissions: [],
          authorizationCodeExchange:options.grantType==='authorization_code',
        });
        if(authority.contractVersion===2&&authority.consentExpiresAt===null){
          if(!persistent)throw new ApiError('INCOMPATIBLE_VERSION','The persisted OAuth contract cannot read this Grant.',503);
          return;
        }
        if(authority.contractVersion!==1||typeof authority.consentExpiresAt!=='number'||!Number.isSafeInteger(authority.consentExpiresAt))
          throw new ApiError('INCOMPATIBLE_VERSION','The original Grant lifetime could not be verified.',503);
        const remaining=Math.floor((authority.consentExpiresAt-Date.now())/1000);
        if(remaining<60)throw new ApiError('REVOKED','The legacy consent cannot cover another token lifetime.',403);
        // The SDK applies refreshTokenTTL on initial exchange only. It retains
        // the original absolute expiry when rotating a legacy refresh token.
        return {accessTokenTTL:Math.min(LEGACY_ACCESS_TOKEN_TTL_SECONDS,remaining),refreshTokenTTL:LEGACY_CONSENT_TTL_SECONDS};
      } catch (error) {
        if(error instanceof ApiError&&['OAUTH_CODE_EXPIRED','OAUTH_CODE_REPLAYED'].includes(error.code))
          audit.oauthReason=error.code;
        const invalid=error instanceof ApiError&&
          ['REVOKED','AUTH_REQUIRED','NOT_FOUND','OAUTH_CODE_EXPIRED','OAUTH_CODE_REPLAYED'].includes(error.code);
        throw new OAuthError(invalid?'invalid_grant':'temporarily_unavailable',{
          description:'Grant is unavailable under current assignment or policy.',
          ...(invalid?{}:{statusCode:503}),
        });
      }
    },
    onError: (info) => { audit.oauthReason=oauthSdkReason(info.internal)??audit.oauthReason; return undefined; },
  });
}
async function mcp(
  request: Request,
  env: Env,
  props: AuthProps,
  agentId: string,
  audit:{route:AuditRoute|null},
  ingressSignal: AbortSignal,
): Promise<Response> {
  if (props.contractVersion === 2) {
    // A well-formed, validated tools/call will perform the fresh authoritative
    // Registry check *inside* mcpDevelopment with its exact Target and needed
    // permissions. Do not issue a redundant generic check on the same request.
    // Unknown protocol messages, invalid calls and tools/list still fail closed
    // under the original generic Grant check before reaching the MCP handler.
    const inspection=await inspectDevelopmentCall(request);
    if(inspection.method!==null)audit.route=classifyMcpMethod(inspection.method);
    if (env.DEVELOPMENT_CONTRACT_V2_EXECUTION_ENABLED !== 'true' || !inspection.scoped) {
      await rpc<{agent:AgentRecord}>(registry(env), '/internal/authorize', {
        props, agentId, resource: new URL('/mcp/' + agentId, request.url).href,
      });
    }
    if (env.DEVELOPMENT_CONTRACT_V2_EXECUTION_ENABLED !== 'true')
      throw new ApiError('UPGRADE_REQUIRED', 'The v2 tool catalog is disabled during rollout.', 409);
    return mcpDevelopment(request,env,props,agentId,ingressSignal);
  }
  // Old Grants are not current development authority. Check the original
  // Registry scope first so a revoked Grant remains revoked; never fall back
  // to the historical public catalog, resource library or execution route.
  await rpc(registry(env), "/internal/authorize", { props, agentId, permissions: [] });
  throw new ApiError("UPGRADE_REQUIRED", "This Connector uses the retired contract. Upgrade the Connector and authorize it again.", 409);
}
async function transportMcp(request: Request, factory: () => Server): Promise<Response> {
  // A fresh Server per request is stateless. No standalone stream can
  // receive events from another request, and there is no session to delete.
  if(request.method==='GET'||request.method==='DELETE')
    return new Response(null,{status:405,headers:{Allow:'POST'}});
  // The SDK's classifier owns malformed-modern behavior; never guess from one header.
  if (
    await isLegacyRequest(request, undefined, { maxRequestBodySize: MAX_BODY })
  ) {
    const server = factory();
    const transport = new WebStandardStreamableHTTPServerTransport({
      enableJsonResponse: true,
      maxRequestBodySize: MAX_BODY,
      supportedProtocolVersions: ["2025-11-25", "2025-06-18", "2025-03-26"],
    });
    await server.connect(transport);
    return transport.handleRequest(request);
  }
  const modern = createMcpHandler(factory, {
    legacy: "reject",
    responseMode: "auto",
    maxRequestBodySize: MAX_BODY,
  });
  return modern.fetch(request);
}
function mcpDevelopment(request: Request, env: Env, props: AuthProps, agentId: string,
  ingressSignal: AbortSignal): Promise<Response> {
  const make = () => {
    const server = new Server({name:'perch-mcp',version:VERSION},{
      capabilities:{tools:{}}, supportedProtocolVersions:['2026-07-28','2025-11-25','2025-06-18','2025-03-26'],
      instructions:'Discover assigned Workspaces with workspace_status. Use the explicitly intended canonical Target. Retain operationKey across transport retry. Reconcile uncertain effects before requesting new work.',
      jsonSchemaValidator:new CfWorkerJsonSchemaValidator(),
    });
    server.setRequestHandler('tools/list',()=>({tools:developmentToolDefinitions.map(tool=>({
      ...tool,inputSchema:discoveryInputSchema(tool.inputSchema),
      title:tool.name.replaceAll("_"," ").replace(/^./,c=>c.toUpperCase()),
      description:tool.description+(branchGuidance[tool.name]??''),
      // Current OpenAI tool descriptor convention plus the legacy mirror.
      // Neither is authorization; the resource server verifies every call.
      securitySchemes:[{type:"oauth2",scopes:["mcp"]}],
      _meta:{securitySchemes:[{type:"oauth2",scopes:["mcp"]}]},
    })) as unknown as Tool[]}));
    server.setRequestHandler('tools/call',async (incoming)=>{
      let data: Record<string,unknown>, images: McpImageBlock[] = [], isError = false;
      let target: string | undefined;
      let operationKey: string | undefined;
      let operationId: string | undefined;
      let submitted = false;
      const resultOp = incoming.params.name === 'operation_status' || incoming.params.name === 'cancel_operation';
      const discoveryOnly=incoming.params.name==='workspace_status'&&incoming.params.arguments?.verifySource!==true;
      let cancelSent = false;
      let admitted: Record<string,unknown> | undefined;
      try {
        const call = parseDevelopmentCall(incoming.params.name,incoming.params.arguments ?? {});
        target = call.delivery?.target ?? (typeof call.args.target === 'string' ? call.args.target : undefined);
        operationKey = call.delivery?.operationKey ??
          (resultOp && typeof call.args.operationKey === 'string' ? call.args.operationKey : undefined);
        if (resultOp && typeof call.args.operationId === 'string') operationId = call.args.operationId;
        const inputScope = {props,agentId,...(target ? {target} : {})};
        if (call.name === 'workspace_status' && call.args.verifySource !== true) {
          data = await rpc(registry(env),'/internal/v2/discover',{...inputScope,args:call.args});
        } else {
          const requested = parseTarget(target);
          const name = call.name as keyof typeof developmentToolArgs;
          const verifiedStatus = call.name === 'workspace_status';
          const stub = workspace(env,requested.workspaceId);
          if (resultOp) {
            // There is no new admission to authorize. The Workspace resolves
            // the *original* Operation first, then freshly checks its exact
            // Connector/Grant/Target against Registry before any cancellation
            // or release of results. An earlier generic Registry call here
            // duplicated reads and did not authorize that original scope.
            cancelSent=call.name==='cancel_operation';
            data = await rpc(stub, call.name === 'operation_status' ? '/internal/status' : '/internal/cancel', {
              ...inputScope,workspaceId:requested.workspaceId,
              operationId:call.args.operationId,operationKey:call.args.operationKey,
              ...(call.name==='operation_status'?{waitMs:call.args.waitMs??5000}:{}),
            },{},call.name==='operation_status'?ingressSignal:undefined);
          } else {
            const needed = verifiedStatus ? ['READ_SOURCE'] : requiredPermissionsV2(name,call.args);
            const auth = await rpc<{ workspace: WorkspaceRecord; grant: {permissions:string[]}; policyRevision:number }>(
              registry(env), '/internal/authorize', {...inputScope,permissions:needed,resultAccess:true});
            operationKey ??= 'k2.'+Date.now()+'.'+crypto.randomUUID();
            submitted = true;
            data = await rpc(stub,'/internal/admit',{
              ...inputScope,workspace:auth.workspace,policyRevision:auth.policyRevision,
              tool:verifiedStatus?'workspace_status_verified':call.name,args:verifiedStatus?{}:call.args,
              effectPlanVersion:2,
              operationKey,mutating:!verifiedStatus&&hasEffectV2(name,call.args),
              requiredPermissions:needed,permissions:auth.grant.permissions.filter(permission=>auth.workspace.permissions.includes(permission)),
            });
            operationId=typeof data.operationId==='string'?data.operationId:undefined;
            admitted=data;
            const waitMs=call.delivery?.waitMs??5000;
            // A terminal replay uses the same scoped status projection as
            // ordinary completion (including committed image hydration).
            const active=['ADMITTED','DISPATCHED','RUNNING'].includes(String(data.phase));
            if(operationId&&data.resultAvailability!=='EXPIRED'&&(!active||waitMs>0))
              data=await rpc(stub,'/internal/status',{...inputScope,workspaceId:requested.workspaceId,
                operationId,waitMs:active?waitMs:0},{},ingressSignal);
          }
          const availability = data.resultAvailability;
          if (availability === 'TOO_LARGE' || availability === 'EXPIRED' || availability === 'UNAVAILABLE') {
            data = omitDevelopmentResult(data, availability);
          } else {
            try {
              const projected = projectMcpImages(data);
              const body = projected.data as Record<string, unknown>;
              if (new TextEncoder().encode(JSON.stringify(body)).length > 248_000) {
                data = omitDevelopmentResult(data, 'TOO_LARGE');
              } else {
                data = body;
                images = projected.images;
              }
            } catch (error) {
              data = omitDevelopmentResult(data,
                error instanceof ApiError && error.code === 'LIMIT_EXCEEDED' ? 'TOO_LARGE' : 'UNAVAILABLE');
            }
          }
        }
        if(admitted)data={...data,admissionOutcome:'ADMITTED'};
        isError=(!resultOp&&['REJECTED','PARTIAL','UNKNOWN','CANCELLED'].includes(String(data.phase)))||
          typeof data.resultAvailability==='string';
      } catch(error) {
        isError = true;
        const known = error instanceof ApiError || error instanceof ToolError;
        const rejectedBeforeEffect=error instanceof ApiError&&error.operationRejectedBeforeEffect;
        const deniedProjection=error instanceof ApiError&&[401,403,404].includes(error.status);
        const uncertain = (submitted||cancelSent) && !rejectedBeforeEffect && !admitted;
        if(admitted&&!deniedProjection){
          data={...omitDevelopmentResult(admitted,'UNAVAILABLE'),admissionOutcome:'ADMITTED'};
        }else data = {contractVersion:2,target:target ?? null,
          operationId:uncertain&&cancelSent ? operationId??null : null,
          operationKey:operationKey ?? null,serverTimeMs:Date.now(),traceId:crypto.randomUUID(),
          phase:admitted?.phase ?? (uncertain ? 'UNKNOWN' : 'REJECTED'),
          effectState:admitted?.effectState ?? (uncertain ? 'UNKNOWN' : 'NONE'),result:null,
          ...(admitted||!resultOp&&!discoveryOnly?{admissionOutcome:admitted?'ADMITTED':uncertain?'UNKNOWN':'REJECTED'}:{}),
          ...(admitted ? {resultAvailability:'UNAVAILABLE',resultUnavailableReason:'ACCESS_DENIED'} :
            uncertain ? {resultAvailability:'UNAVAILABLE'} : {}),
          error:{code:known ? error.code : 'INTERNAL_ERROR',
            message:known ? error.message : 'Request failed before a receipt was available.',
            retryable:false,
            recovery:uncertain ? 'Inspect the exact operation by its original key or ID when authorized. Do not replay the intent.'
              : known ? error.recovery : 'Inspect Workspace status before submitting new work.'}};
      }
      return {content:[{type:'text' as const,text:JSON.stringify(data)},...images],structuredContent:data,isError};
    });
    return server;
  };
  return transportMcp(request,make);
}
async function route(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  audit:{route:AuditRoute|null;oauthReason?:string},
): Promise<Response> {
  const u = new URL(request.url),
    path = u.pathname;
  // Liveness must remain available when the Registry Durable Object is failing.
  if (path === "/live")
    return json({ ok: true, version: VERSION, role: "worker-liveness",
      automaticRetirementSupported:true,
      xpiWriterExclusionVersion:1,xpiStorageScopeVersion:1,xpiBackgroundGatewayVersion:1,
      xpiStorageDiagnosticsVersion:2,...gatewayBuildIdentity(env) });
  if (path === "/health") {
    const probe = await probeRegistryHealth(() => registry(env).fetch(
      new Request("https://internal/internal/health") as never,
    ) as unknown as Promise<Response>);
    if (probe.failure?.error)
      reportIncident(env, ctx, incident("worker", "/health", 503,
        probe.failure.error, probe.failure.traceId));
    // Provenance is attached at the Worker boundary, not inferred from DO
    // state, and remains available even when Registry health is degraded.
    const health=await probe.response.json() as Record<string,unknown>;
    return json({...health,...gatewayBuildIdentity(env),
      xpiWriterExclusionVersion:1,xpiStorageScopeVersion:1,
      xpiStorageDiagnosticsVersion:2},probe.response.status);
  }
  if (path === "/setup")
    return html(
      "<h1>Perch MCP gateway</h1><p>Install the qualified Perch MCP Firefox extension (XPI). Open its options page and follow the pairing instructions for this gateway origin. The URL grants no access.</p><p>This candidate requires the live acceptance checklist before a full release.</p>",
    );
  const migrationMatch=/^\/api\/v1\/admin\/workspaces\/([A-Za-z0-9_-]+)\/storage-migration$/.exec(path);
  if(migrationMatch) {
    if(!["GET","POST"].includes(request.method))
      throw new ApiError("INVALID_INPUT","GET or POST required.",405);
    bearer(request); // Shape only; Registry verifies the current admin credential.
    const authenticated=await registry(env).fetch(new Request(
      new URL('/api/v1/admin/workspaces/'+migrationMatch[1],request.url),
      {method:'GET',headers:request.headers}) as never) as unknown as Response;
    if(!authenticated.ok)return authenticated;
    const current=await authenticated.json() as {revision:number};
    let body:Record<string,unknown>={action:'status'};
    if(request.method==='GET'&&(u.searchParams.has('review')||u.searchParams.has('after'))) {
      const {searchParams}=u;
      if(searchParams.getAll('review').length!==1||searchParams.get('review')!=='historical-holds'||
        searchParams.getAll('after').length>1||[...searchParams.keys()].some(key=>key!=='after'&&key!=='review'))
        throw new ApiError('INVALID_INPUT','An exact historical Hold review and optional after cursor are required.');
      const after=searchParams.get('after');
      body={action:'review-historical-holds',...(after===null?{}:{after:id(after,'after')})};
    }else if(request.method==='POST') {
      body=await parseBody(request,1024);
      if(Object.keys(body).some(key=>!['action','expectedRevision'].includes(key))||
          !['step','resume','backfill-late-evidence'].includes(String(body.action))||body.expectedRevision!==current.revision)
        throw new ApiError('STALE_REVISION','Exact action and current Workspace revision required.',409);
      const key=request.headers.get('Idempotency-Key');
      if(!key||!/^[A-Za-z0-9_-]{1,128}$/.test(key))
        throw new ApiError('INVALID_INPUT','Idempotency-Key required.');
      body={action:body.action,idempotencyKey:key};
    }
    return json(await rpc(workspace(env,migrationMatch[1]!),'/internal/migration',{
      ...body,workspaceId:migrationMatch[1],
    }));
  }
  const recoveryMatch = /^\/api\/v1\/admin\/workspaces\/([a-zA-Z0-9_-]+)\/recovery$/.exec(path);
  const terminalReconciliation = /^\/api\/v1\/admin\/workspaces\/([A-Za-z0-9_-]{1,128})\/terminal-reconciliation$/.exec(path);
  if(terminalReconciliation){
    if(request.method!=='GET')throw new ApiError('INVALID_INPUT','Terminal reconciliation is read-only.',405);
    // The original Workspace may already be retired. Authenticate against
    // the installation owner before opening its retained journal identity.
    const authenticated=await registry(env).fetch(new Request(new URL(path,request.url),
      {method:'GET',headers:request.headers}) as never) as unknown as Response;
    if(!authenticated.ok)return authenticated;
    try { await authenticated.body?.cancel(); } catch { /* The authority was already checked. */ }
    const workspaceId=terminalReconciliation[1]!;
    return json(await rpc(workspace(env,workspaceId),'/internal/terminal-reconciliation',{workspaceId}));
  }
  const operationTrace = /^\/api\/v1\/admin\/workspaces\/([A-Za-z0-9_-]{1,128})\/operation-diagnostics$/.exec(path);
  if(operationTrace){
    if(request.method!=='GET')throw new ApiError('INVALID_INPUT','Operation diagnostics are read-only.',405);
    const workspaceId=operationTrace[1]!;
    const authenticated=await registry(env).fetch(new Request(new URL('/api/v1/admin/workspaces/'+workspaceId,request.url),
      {method:'GET',headers:request.headers}) as never) as unknown as Response;
    if(!authenticated.ok)return authenticated;
    try { await authenticated.body?.cancel(); } catch { /* The authority was already checked. */ }
    return json(await rpc(workspace(env,workspaceId),'/internal/operation-diagnostics',{workspaceId}));
  }
  if (recoveryMatch) {
    if (request.method !== "GET")
      throw new ApiError("INVALID_INPUT", "Recovery status is read-only.", 405);
    // Reuse the existing admin authorization and Workspace visibility check;
    // never expose the internal Durable Object endpoint unauthenticated.
    const authenticated = (await registry(env).fetch(
      new Request(new URL("/api/v1/admin/workspaces/" + recoveryMatch[1], request.url),
        {method:"GET",headers:request.headers}) as never,
    )) as unknown as Response;
    if (!authenticated.ok) return authenticated;
    const query=new URL(request.url).searchParams;
    const operationId=query.get('operationId'),receiptDigest=query.get('receiptDigest');
    if((operationId!==null||receiptDigest!==null)&&
      (!operationId||!receiptDigest||query.getAll('operationId').length!==1||query.getAll('receiptDigest').length!==1))
      throw new ApiError('INVALID_INPUT','Select one Operation and one exact late receipt digest.');
    return json(await rpc(workspace(env,recoveryMatch[1]!),
      "/internal/recovery",{workspaceId:recoveryMatch[1],...(operationId?{operationId,receiptDigest}:{})}));
  }
  if (path.startsWith("/api/v1/admin/")) {
    const resolveMatch=request.method==='POST'?/^\/api\/v1\/admin\/workspaces\/([^/]+)\/resolve$/.exec(path):null;
    let resolutionScope:{workspaceId:string;operationId:string}|undefined;
    if (resolveMatch) {
      const workspaceId=id(resolveMatch[1],'workspaceId');
      const check = new Request(new URL("/api/v1/admin/workspaces/"+workspaceId, request.url), {
        headers: request.headers,
      });
      const authenticated = (await registry(env).fetch(
        check as never,
      )) as unknown as Response;
      if (!authenticated.ok) return authenticated;
      try { await authenticated.body?.cancel(); } catch { /* The authority was already checked. */ }
      const b = await parseBody(request.clone());
      resolutionScope={workspaceId,operationId:id(b.operationId,'operationId')};
      const op = await rpc(workspace(env, workspaceId), "/internal/status", resolutionScope);
      if (
        op.epoch !== b.epoch ||
        op.bindingRevision !== b.bindingRevision ||
        !["UNKNOWN", "PARTIAL"].includes(String(op.status))
      )
        throw new ApiError(
          "APPROVAL_REQUIRED",
          "Exact unresolved operation metadata required.",
          409,
        );
    }
    const response = (await registry(env).fetch(
      request as never,
    )) as unknown as Response;
    if (response.ok && resolutionScope) {
      const resolution = (await response.json()) as Record<string, unknown>;
      if(resolution.workspaceId!==resolutionScope.workspaceId||resolution.operationId!==resolutionScope.operationId)
        throw new ApiError('GATEWAY_DEGRADED','The Registry resolution identity could not be verified.',503);
      const outcome = await rpc(
        workspace(env, resolutionScope.workspaceId),
        "/internal/resolve",
        resolution,
      );
      if(outcome.operationId!==resolutionScope.operationId||outcome.resolution===undefined||
        versionedReceiptDigest(outcome.resolution)!==versionedReceiptDigest(resolution.resolution))
        throw new ApiError('GATEWAY_DEGRADED','The Workspace resolution acknowledgement could not be verified.',503);
      const applied=await rpc(registry(env),'/internal/resolution-applied',{
        ...resolutionScope,epoch:resolution.epoch,bindingRevision:resolution.bindingRevision,
        resolutionDigest:versionedReceiptDigest(outcome.resolution),
      });
      if(applied.ok!==true)
        throw new ApiError('GATEWAY_DEGRADED','The Registry did not confirm the original Workspace resolution.',503);
      return json(outcome);
    }
    return response;
  }
  if (path === '/api/v1/tab/rebind-proof')
    return await registry(env).fetch(request as never) as unknown as Response;
  if (path.startsWith("/api/v1/tab/")) {
    type TabRegistryStatus={active:boolean;recoveryMinimumLeaseEpoch?:number};
    if(path==='/api/v1/tab/socket') {
      if(env.PUSH_NOTIFICATIONS_ENABLED!=='true')
        throw new ApiError('NOT_FOUND','Notifications are disabled.',404);
      validatePushUpgrade(request);
      const values=u.searchParams.getAll('workspaceId');
      if(values.length!==1||[...u.searchParams.keys()].some(key=>key!=='workspaceId')||
          !/^[A-Za-z0-9_-]{1,128}$/.test(values[0]!))
        throw new ApiError('INVALID_INPUT','Exact Workspace ID required.');
      const active=await rpc<TabRegistryStatus>(registry(env),"/internal/tab-active",
        {workspaceId:values[0]});
      if(active.active!==true)throw new ApiError("REVOKED",
        "Workspace configuration was removed.",403);
      const headers=new Headers(request.headers);
      headers.delete('X-Perch-Registry-Recovery-Epoch');
      if(active.recoveryMinimumLeaseEpoch!==undefined)
        headers.set('X-Perch-Registry-Recovery-Epoch',String(active.recoveryMinimumLeaseEpoch));
      return await workspace(env,values[0]!).fetch(new Request(request,{headers}) as never) as unknown as Response;
    }
    const clone = request.clone(),
      body = await parseBody(clone);
    if (
      typeof body.workspaceId !== "string" ||
      !/^[A-Za-z0-9_-]{1,128}$/.test(body.workspaceId)
    )
      throw new ApiError("INVALID_INPUT", "Workspace ID required.");
    if(path===completionReceiptPath&&!completionReceiptRequestSchema.safeParse(body).success)
      throw new ApiError('INVALID_INPUT','An exact completion receipt is required.');
    // A cached Workspace-DO lease is not authoritative after Registry
    // retirement. Fence every tab request, including poll, heartbeat and
    // reply, before reaching the old DO. Never rely on an untrusted version
    // field in the content request to skip this check.
    const active=await rpc<TabRegistryStatus>(registry(env),"/internal/tab-active",
      {workspaceId:body.workspaceId});
    if(active.active!==true)throw new ApiError("REVOKED",
      "Workspace configuration was removed.",403);
    const retainedReceipt=path===completionReceiptPath||path==='/api/v1/tab/reply'&&body.phase!=='RUNNING';
    if(active.recoveryMinimumLeaseEpoch!==undefined&&path!=='/api/v1/tab/claim'&&path!=='/api/v1/tab/release'&&
        !retainedReceipt&&(typeof body.epoch!=='number'||body.epoch<active.recoveryMinimumLeaseEpoch))
      throw new ApiError('REVOKED','Browser lease was superseded by credential recovery.',403);
    const waitMs = path === "/api/v1/tab/poll" ? pollWaitMs(body.waitMs) : 0;
    const response = await workspace(env, body.workspaceId).fetch(
      request as never,
    ) as unknown as Response;
    return path === "/api/v1/tab/poll" ? paceIdlePoll(response, waitMs) : response;
  }
  const match =
    /^\/(?:\.well-known\/oauth-protected-resource\/)?mcp\/([a-zA-Z0-9_-]+)$/.exec(
      path,
    );
  const config = await rpc<Configuration>(
    registry(env), "/internal/config", match ? {agentId:match[1]} : undefined,
  );
  if (!config.issuer || u.origin !== config.issuer)
    throw new ApiError(
      "SETUP_REQUIRED",
      "Gateway canonical issuer is not configured for this origin.",
      503,
    );
  const authorizationServer = oauthServer(config, env,audit);
  if (path === "/authorize") {
    const oauth = authorizationServer.getOAuthApi(env);
    let auth: AuthRequest;
    try {
      auth = await oauth.parseAuthRequest(request);
    } catch (error) {
      if (error instanceof AuthorizationError) {
        if (error.redirectTo) return Response.redirect(error.redirectTo, 302);
        return html(
          "<h1>Authorization refused</h1><p>" + escape(error.message) + "</p>",
        );
      }
      throw error;
    }
    if (auth.codeChallengeMethod !== "S256" || !auth.codeChallenge)
      throw new ApiError(
        "INVALID_INPUT",
        "PKCE S256 is required for every connector.",
      );
    if (auth.scope.some((s) => !["mcp", "offline_access"].includes(s)))
      throw new ApiError("SCOPE_DENIED", "Unsupported OAuth scope.", 403);
    const pending = await rpc<{
      id: string;
      code: string;
      handle: string;
      agentLabel: string;
      workspaceLabel: string | null;
      contractVersion: 1 | 2;
      permissionCeiling?: string[];
      clientId: string;
      redirectUri: string;
      scope: string[];
    }>(registry(env), "/internal/oauth/pending", {
      request:auth,originClass:originClass(request),origin:request.headers.get('origin')??'',
    });
    const connectorConsent = pending.contractVersion === 2;
    return html(
      "<h1>Approve in Perch MCP</h1><p>Open Perch MCP → " + (connectorConsent ? "Connectors" : "Agents") +
        " in the Perchance editor and match code <code>" + escape(pending.code) +
        "</code>.</p><dl><dt>" + (connectorConsent ? "Connector" : "Agent") +
        "</dt><dd>" + escape(pending.agentLabel) + "</dd>" +
        (connectorConsent
          ? "<dt>Resource</dt><dd>" + escape(auth.resource ?? "") + "</dd><dt>Permission ceiling</dt><dd>" +
            escape((pending.permissionCeiling ?? []).join(", ")) + "</dd>"
          : "<dt>Workspace</dt><dd>" + escape(pending.workspaceLabel ?? "") + "</dd>") +
        "<dt>Client</dt><dd>" +
        escape(pending.clientId) +
        "</dd><dt>Callback</dt><dd>" +
        escape(pending.redirectUri) +
        "</dd><dt>Scopes</dt><dd>" +
        escape(pending.scope.join(" ")) +
        '</dd></dl><form method="POST" action="/authorize/complete"><input type="hidden" name="id" value="' +
        escape(pending.id) +
        '"><input type="hidden" name="handle" value="' +
        escape(pending.handle) +
        '"><button type="submit">Continue after approval</button></form><p>Expires in five minutes. Do not approve a request you did not initiate.</p>',
      true,pending.redirectUri,
    );
  }
  if (path === "/authorize/complete") {
    if (request.method !== "POST")
      throw new ApiError("INVALID_INPUT", "POST required.", 405);
    const o = request.headers.get("origin");
    // The one-time handle, exact Registry approval and PKCE S256 are the
    // authorization proof. Do not rely on Origin in form navigation, because
    // privacy policies can legitimately make it "null".
    // Explicit foreign origins and explicit cross-site Fetch Metadata remain
    // rejected; a null origin never receives CORS read permission.
    if (
      (o && o !== "null" && o !== config.issuer && o !== u.origin) ||
      (request.headers.get("sec-fetch-site") === "cross-site" &&
        o !== config.issuer && o !== u.origin)
    )
      throw new ApiError(
        "SCOPE_DENIED",
        "Authorization completion must originate from the gateway form.",
        403,
      );
    if (Number(request.headers.get("content-length") ?? 0) > 4096)
      throw new ApiError(
        "LIMIT_EXCEEDED",
        "Authorization form too large.",
        413,
      );
    if (
      !request.headers
        .get("content-type")
        ?.startsWith("application/x-www-form-urlencoded")
    )
      throw new ApiError(
        "INVALID_INPUT",
        "URL-encoded authorization form required.",
        415,
      );
    const reader = request.body?.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    if (reader)
      for (;;) {
        const next = await reader.read();
        if (next.done) break;
        size += next.value.length;
        if (size > 4096) {
          await reader.cancel();
          throw new ApiError(
            "LIMIT_EXCEEDED",
            "Authorization form too large.",
            413,
          );
        }
        chunks.push(next.value);
      }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.length;
    }
    const form = new URLSearchParams(
      new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    );
    if (
      [...form.keys()].some((k) => !["id", "handle"].includes(k)) ||
      form.getAll("id").length !== 1 ||
      form.getAll("handle").length !== 1
    )
      throw new ApiError(
        "INVALID_INPUT",
        "Exact authorization handle required.",
      );
    let result: {
      state: string;
      redirectTo?: string;
      redirectUri?:string;
      request?: AuthRequest;
      grant?: { id: string; permissions: string[] };
      props?: AuthProps;
    };
    try {
      result = await rpc<typeof result>(registry(env), "/internal/oauth/consume", {
        id: form.get("id"),
        handle: form.get("handle"),
      });
    } catch (error) {
      if (error instanceof ApiError && error.code === "EXPIRED")
        return html(
          "<h1>Authorization expired</h1><p>The five-minute approval window has closed. Restart connector authorization from ChatGPT; do not retry an expired code.</p>",
        );
      throw error;
    }
    if(result.state==="exchange_started"||result.state==="completed")
      return callbackAlreadySubmitted(result.state==="exchange_started");
    if (result.state === "processing")
      return retryCompletionForm(
        form.get("id") ?? "", form.get("handle") ?? "",
        "Authorization is completing",result.redirectUri,
      );
    if (result.state === "failed")
      return html(
        "<h1>Authorization could not complete</h1><p>The provisional Grant was revoked. Restart authorization from ChatGPT.</p>",
      );
    if (result.state === "revoked")
      return html(
        "<h1>Authorization revoked</h1><p>The Workspace Grant is no longer active. Restart authorization from ChatGPT after checking the Workspace binding.</p>",
      );
    if (result.state === "pending")
      // Preserve the one-time authorization handle so an early click can be
      // retried in place; never require browser Back or a new OAuth flow.
      return html(
        '<h1>Approval pending</h1><p>Open Perch MCP → Agents and approve the matching request. Return here and check again.</p>' +
          '<form method="POST" action="/authorize/complete"><input type="hidden" name="id" value="' +
          escape(form.get("id") ?? "") +
          '"><input type="hidden" name="handle" value="' +
          escape(form.get("handle") ?? "") +
          '"><button type="submit">Check approval again</button></form>' +
          "<p>Requests expire five minutes after they are created.</p>",
        true,result.redirectUri,
      );
    if (result.state === "denied" && result.request)
      return Response.redirect(
        authorizationErrorRedirect(result.request, "access_denied"),
        302,
      );
    if (result.state !== "approved" || !result.request || !result.props)
      return html(
        "<h1>Authorization no longer recoverable</h1><p>This code was issued by an older release, denied or expired. Start a fresh connector authorization in ChatGPT. No duplicate Grant will be issued.</p>",
      );
    const approval = {
      id: form.get("id"),
      handle: form.get("handle"),
      grantId: result.props.grantId,
    };
    let completed: { redirectTo: string };
    try {
      completed = await authorizationServer
        .getOAuthApi(env)
        .completeAuthorization({
          request: result.request,
          userId: "operator",
          metadata: {
            grantId: result.props.grantId,
            agentId: result.props.agentId,
          },
          scope: [
            "mcp",
            ...(result.request.scope.includes("offline_access")
              ? ["offline_access"]
              : []),
          ],
          props: result.props,
          revokeExistingGrants: false,
        });
    } catch (error) {
      // Do not leave a privileged orphan Grant if the OAuth SDK fails.
      await rpc(registry(env), "/internal/oauth/abort-completion", approval)
        .catch(() => undefined);
      throw error;
    }
    try {
      await rpc(registry(env), "/internal/oauth/redirect-commit", {
        ...approval, redirectTo: completed.redirectTo,
      });
    } catch (error) {
      // A lost commit response is ambiguous. Read back the sealed redirect
      // before revoking anything; never issue a second OAuth code.
      try {
        const current = await rpc<{ state: string; redirectTo?: string }>(
          registry(env), "/internal/oauth/consume", {
            id: approval.id, handle: approval.handle,
          },
        );
        if (current.state === "completed" &&
            current.redirectTo === completed.redirectTo)
          return callbackRedirect(current.redirectTo);
      } catch { /* Underlying storage may be unavailable. */ }
      await rpc(registry(env), "/internal/oauth/abort-completion", approval)
        .catch(() => undefined);
      throw error;
    }
    return callbackRedirect(completed.redirectTo);
  }
  if (match) {
    const agentId = match[1]!,
      resource = config.issuer + "/mcp/" + agentId;
    if (!config.resources.includes(resource))
      throw new ApiError("NOT_FOUND", "Agent endpoint is unavailable.", 404);
    const host = new OAuthResourceServer<Env, AuthProps>({
      resourceMetadata: { resource, authorization_servers: [config.issuer] },
      requiredScopes: ["mcp"],
      validateToken: () => async (resource, token) => {
        const result = await authorizationServer.validateToken<AuthProps>(
          resource,
          token,
          env,
        );
        if (!result) return null;
        return result;
      },
      handler: {
        // Preserve the original ingress signal independently of OAuth request wrapping.
        // It observes result delivery only; admission/cancel never use this signal.
        fetch: (req, _env, context) => mcp(req, env, context.props, agentId,audit,request.signal),
      },
    });
    return host.fetch(request, env, ctx as never);
  }
  if (path === "/register" && request.method === "POST")
    await rpc(registry(env), "/internal/registration-budget", {});
  return authorizationServer.fetch(request, env, ctx as never);
}
type AuditRoute = "authorize" | "authorize_complete" | "token" | "register" | "mcp_initialize" | "mcp_initialized" | "mcp_discover" | "mcp_tools_list" | "mcp_get" | "mcp_unknown";
const ingressAdmission=new IngressAdmission();
const oauthAuditAdmission=new OAuthAuditAdmission();
// Never consume or clone an MCP request for observability. Modern clients
// identify the method in the header; legacy POST is deliberately coarse.
function auditMcpRoute(request:Request):AuditRoute|null {
  if(!/^\/mcp\/[A-Za-z0-9_-]{1,128}$/.test(new URL(request.url).pathname))return null;
  if(request.method==="GET")return "mcp_get";
  if(request.method!=="POST")return null;
  return classifyMcpMethod(request.headers.get("Mcp-Method"));
}
function classifyMcpMethod(method:string|null):AuditRoute|null{
  switch(method){
    case "initialize":return "mcp_initialize";
    case "notifications/initialized":return "mcp_initialized";
    case "server/discover":return "mcp_discover";
    case "tools/list":return "mcp_tools_list";
    case "tools/call":return null;
    default:return "mcp_unknown";
  }
}

function auditRoute(path: string): AuditRoute | null {
  if (path === "/authorize") return "authorize";
  if (path === "/authorize/complete") return "authorize_complete";
  if (path === "/token") return "token";
  if (path === "/register") return "register";
  return null;
}
function originClass(request: Request): string {
  const value = request.headers.get("origin");
  if (!value) return "missing";
  if (value === "null") return "null";
  if (value === new URL(request.url).origin) return "same";
  if (value === "https://perchance.org") return "perchance";
  if (value === "https://chatgpt.com" || value === "https://chat.openai.com") return "chatgpt";
  return "other";
}
function auditOAuth(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  status: number,
  code: string,
  traceId: string,
  mcpRoute?:AuditRoute|null,
  response?:Response,
  sdkReason?:string,
): void {
  try {
  const routeName = mcpRoute??auditRoute(new URL(request.url).pathname);
  if (!routeName || !["GET", "POST"].includes(request.method)) return;
  // Admission runs before clone/parse, preserving the existing cost ceiling.
  if(!oauthAuditAdmission.allow(routeName,request.method,originClass(request),status,sdkReason??code))return;
  const origin=originClass(request);
  let copy:Response|undefined;
  if(response&&!sdkReason&&wireNeedsBody(routeName,status)){
    try{copy=response.clone();}catch{/* No observation may affect delivery. */}
  }
  const fallback=routeName.startsWith("mcp_")&&status===401
    ?request.headers.has("Authorization")?"MCP_AUTH_REJECTED":"MCP_AUTH_MISSING":
    routeName==="mcp_get"&&status===405?"MCP_STATELESS_GET_UNSUPPORTED":code;
  ctx.waitUntil((async()=>{
    const outcome=sdkReason??(copy?await inspectWireBody(routeName,copy):fallback);
    await rpc(registry(env),"/internal/diagnostic-event",{route:routeName,
      method:request.method,originClass:origin,status,code:outcome,traceId});
  })().catch(()=>undefined));
  } catch { /* Observability must not alter request delivery. */ }
}
export default {
  async fetch(
    request: Request,
    env: Env,
    ctx: ExecutionContext,
  ): Promise<Response> {
    const issuer: string | null = env.ISSUER_URL ?? null;
    let auditEligible=false;
    const mcpAudit:{route:AuditRoute|null;oauthReason?:string}={route:null};
    try {
      if(request.method!=='OPTIONS') {validateIngress(request,env);auditEligible=true;}
      mcpAudit.route=auditMcpRoute(request);
      if (!allowedOrigin(request, env, issuer))
        throw new ApiError(new URL(request.url).pathname === "/api/v1/tab/storage-scope"
          ? "SCOPE_ORIGIN_DENIED" : "SCOPE_DENIED", "Origin is not allowed.", 403);
      if (request.method === "OPTIONS")
        return cors(new Response(null, { status: 204 }), request, env, issuer);
      auditEligible=false;
      ingressAdmission.check(request);
      auditEligible=true;
      const response = await route(request, env, ctx,mcpAudit);
      if (response.status >= 500) {
        const body = await response.clone().json().catch(() => null) as
          { traceId?: unknown } | null;
        const traceId = typeof body?.traceId === "string" ? body.traceId : crypto.randomUUID();
        reportIncident(env, ctx, incident("worker", new URL(request.url).pathname,
          response.status, undefined, traceId));
      }
      if(auditEligible)auditOAuth(
        request, env, ctx, response.status,
        (mcpAudit.route?(response.status===401?"MCP_AUTH_CHALLENGE":response.status>=400?"MCP_HTTP_REJECTED":response.status===202?"MCP_NOTIFICATION_ACCEPTED":"MCP_HTTP_ACCEPTED"):undefined) ??
        response.headers.get("X-Perch-OAuth-Outcome") ??
          (new URL(request.url).pathname === "/token" && response.ok
            ? "TOKEN_EXCHANGE_SUCCEEDED"
            : response.status === 302 ? "REDIRECT_ISSUED" :
              response.status >= 400 ? "HTTP_ERROR" : "PENDING_OR_INFO"),
        crypto.randomUUID(),mcpAudit.route,response,mcpAudit.oauthReason,
      );
      return cors(response, request, env, issuer);
    } catch (error) {
      const traceId = crypto.randomUUID();
      const response = errorResponse(error, traceId);
      if (response.status >= 500)
        reportIncident(env, ctx, incident("worker", new URL(request.url).pathname,
          response.status, error, traceId));
      if(auditEligible)auditOAuth(
        request, env, ctx, response.status,
        error instanceof ApiError ? error.code : "INTERNAL_ERROR",
        traceId,mcpAudit.route,response,mcpAudit.oauthReason,
      );
      return cors(response, request, env, issuer);
    }
  },
  scheduled(_event: ScheduledController, env: Env, ctx: ExecutionContext): void {
    // Independent five-minute health probe; does not claim leases or run tools.
    ctx.waitUntil((async () => {
      const probe = await probeRegistryHealth(() => registry(env).fetch(
        new Request("https://internal/internal/health") as never,
      ) as unknown as Promise<Response>);
      if (!probe.failure) return;
      reportIncident(env, ctx, incident("scheduled", "/health", probe.response.status,
        probe.failure.error, probe.failure.traceId));
    })());
  },
};
