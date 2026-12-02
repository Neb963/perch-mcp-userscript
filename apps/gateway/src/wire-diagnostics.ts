/** Fixed vocabulary only. Never retain raw OAuth responses, tokens, state,
 * client IDs, URLs, JSON-RPC IDs, tool arguments, results or error messages.
 * Response observation is bounded and runs outside delivery. */
const sdkReasons:Record<string,string>={
  "authorization-code-grant:code_replayed": "OAUTH_CODE_REPLAYED",
  "authorization-code-grant:grant_not_found": "OAUTH_CODE_GRANT_NOT_FOUND",
  "authorization-code-grant:code_mismatch": "OAUTH_CODE_MISMATCH",
  "authorization-code-grant:code_malformed": "OAUTH_CODE_MALFORMED",
  "authorization-code-grant:code_missing": "OAUTH_CODE_MISSING",
  "authorization-code-grant:client_mismatch": "OAUTH_CODE_CLIENT_MISMATCH",
  "authorization-code-grant:code_verifier_mismatch": "OAUTH_PKCE_MISMATCH",
  "authorization-code-grant:code_verifier_missing": "OAUTH_PKCE_MISSING",
  "authorization-code-grant:pkce_method_invalid": "OAUTH_PKCE_METHOD_INVALID",
  "authorization-code-grant:redirect_uri_invalid": "OAUTH_REDIRECT_INVALID",
  "authorization-code-grant:redirect_uri_mismatch": "OAUTH_REDIRECT_MISMATCH",
  "authorization-code-grant:redirect_uri_missing": "OAUTH_REDIRECT_MISSING",
  "refresh-token-grant:grant_not_found": "OAUTH_REFRESH_GRANT_NOT_FOUND",
  "refresh-token-grant:refresh_token_expired": "OAUTH_REFRESH_EXPIRED",
  "refresh-token-grant:refresh_token_mismatch": "OAUTH_REFRESH_MISMATCH",
  "refresh-token-grant:refresh_token_malformed": "OAUTH_REFRESH_MALFORMED",
  "refresh-token-grant:refresh_token_missing": "OAUTH_REFRESH_MISSING",
  "refresh-token-grant:client_mismatch": "OAUTH_REFRESH_CLIENT_MISMATCH",
  "resource-indicator:resource_grant_mismatch": "OAUTH_RESOURCE_GRANT_MISMATCH",
  "resource-indicator:resource_not_configured": "OAUTH_RESOURCE_NOT_CONFIGURED",
  "resource-indicator:resource_invalid": "OAUTH_RESOURCE_INVALID",
  "resource-indicator:grant_audience_unbound": "OAUTH_GRANT_AUDIENCE_UNBOUND",
  "client-authentication:client_not_found": "OAUTH_CLIENT_NOT_FOUND",
  "client-authentication:client_secret_mismatch": "OAUTH_CLIENT_SECRET_MISMATCH",
  "client-authentication:client_secret_missing": "OAUTH_CLIENT_SECRET_MISSING",
  "client-authentication:token_endpoint_auth_method_mismatch": "OAUTH_CLIENT_AUTH_METHOD_MISMATCH",
  "client-authentication:client_assertion_invalid": "OAUTH_CLIENT_ASSERTION_INVALID",
  "token-endpoint-request:grant_type_not_supported": "OAUTH_GRANT_TYPE_UNSUPPORTED"
};
export function oauthSdkReason(internal:unknown):string|undefined{
  const v=internal&&typeof internal==="object"?internal as Record<string,unknown>:{};
  if(typeof v.category!=="string"||typeof v.reason!=="string")return;
  const key=v.category+":"+v.reason;
  return Object.hasOwn(sdkReasons,key)?sdkReasons[key]:undefined;
}
export const WIRE_CODES = [...Object.values(sdkReasons),"OAUTH_CODE_EXPIRED",
  "TOKEN_ERROR_INVALID_GRANT","TOKEN_ERROR_INVALID_CLIENT","TOKEN_ERROR_INVALID_REQUEST",
  "TOKEN_ERROR_INVALID_SCOPE","TOKEN_ERROR_INVALID_TARGET","TOKEN_ERROR_UNSUPPORTED_GRANT",
  "TOKEN_ERROR_UNAUTHORIZED_CLIENT","TOKEN_ERROR_TEMPORARY","TOKEN_ERROR_OTHER",
  "TOKEN_RESPONSE_INVALID","MCP_AUTH_MISSING","MCP_AUTH_REJECTED",
  "MCP_STATELESS_GET_UNSUPPORTED","MCP_RPC_INVALID_REQUEST","MCP_RPC_METHOD_NOT_FOUND",
  "MCP_RPC_INVALID_PARAMS","MCP_RPC_INTERNAL","MCP_RPC_PARSE_ERROR","MCP_RPC_OTHER_ERROR",
  "MCP_RPC_INVALID_ENVELOPE","MCP_RPC_RESULT","MCP_DISCOVER_RESULT","MCP_TOOLS_19",
  "MCP_TOOLS_EMPTY","MCP_TOOLS_1","MCP_TOOLS_18","MCP_TOOLS_OTHER_COUNT","MCP_INIT_2025_03_26","MCP_INIT_2025_06_18",
  "MCP_INIT_2025_11_25","MCP_INIT_2026_07_28","MCP_INIT_OTHER",
  "WIRE_BODY_UNAVAILABLE","WIRE_BODY_LIMIT","WIRE_BODY_TIMEOUT","WIRE_UNSUPPORTED_CONTENT",
] as const;
const tokenErrors:Record<string,string>={
  invalid_grant:"TOKEN_ERROR_INVALID_GRANT",invalid_client:"TOKEN_ERROR_INVALID_CLIENT",
  invalid_request:"TOKEN_ERROR_INVALID_REQUEST",invalid_scope:"TOKEN_ERROR_INVALID_SCOPE",
  invalid_target:"TOKEN_ERROR_INVALID_TARGET",unsupported_grant_type:"TOKEN_ERROR_UNSUPPORTED_GRANT",
  unauthorized_client:"TOKEN_ERROR_UNAUTHORIZED_CLIENT",temporarily_unavailable:"TOKEN_ERROR_TEMPORARY",
};
const rpcErrors:Record<string,string>={"-32700":"MCP_RPC_PARSE_ERROR","-32600":"MCP_RPC_INVALID_REQUEST",
  "-32601":"MCP_RPC_METHOD_NOT_FOUND","-32602":"MCP_RPC_INVALID_PARAMS","-32603":"MCP_RPC_INTERNAL"};
const versions:Record<string,string>={"2025-03-26":"MCP_INIT_2025_03_26",
  "2025-06-18":"MCP_INIT_2025_06_18","2025-11-25":"MCP_INIT_2025_11_25","2026-07-28":"MCP_INIT_2026_07_28"};
const row=(v:unknown):Record<string,unknown>=>v&&typeof v==="object"&&!Array.isArray(v)?v as Record<string,unknown>:{};
export function classifyWireJson(route:string,status:number,body:unknown):string{
  const b=row(body);
  if(route==="token"){
    if(status>=400)return typeof b.error==="string"&&Object.hasOwn(tokenErrors,b.error)?tokenErrors[b.error]!:"TOKEN_ERROR_OTHER";
    if(typeof b.access_token!=="string"||!b.access_token||
      typeof b.token_type!=="string"||b.token_type.toLowerCase()!=="bearer"||
      (b.expires_in!==undefined&&(!Number.isSafeInteger(b.expires_in)||Number(b.expires_in)<=0)))
      return "TOKEN_RESPONSE_INVALID";
    return "TOKEN_EXCHANGE_SUCCEEDED";
  }
  if(b.jsonrpc!=="2.0")return "MCP_RPC_INVALID_ENVELOPE";
  if(b.error!==undefined){const e=row(b.error);return typeof e.code==="number"?
    rpcErrors[String(e.code)]??"MCP_RPC_OTHER_ERROR":"MCP_RPC_INVALID_ENVELOPE";}
  if(!Object.hasOwn(b,"result"))return "MCP_RPC_INVALID_ENVELOPE";
  const result=row(b.result);
  if(route==="mcp_tools_list"||Array.isArray(result.tools))
    return Array.isArray(result.tools)?result.tools.length===19?"MCP_TOOLS_19":
      result.tools.length===0?"MCP_TOOLS_EMPTY":result.tools.length===1?"MCP_TOOLS_1":result.tools.length===18?"MCP_TOOLS_18":"MCP_TOOLS_OTHER_COUNT":"MCP_RPC_INVALID_ENVELOPE";
  if(route==="mcp_initialize"||typeof result.protocolVersion==="string")
    return typeof result.protocolVersion==="string"&&Object.hasOwn(versions,result.protocolVersion)?
      versions[result.protocolVersion]!:"MCP_INIT_OTHER";
  if(route==="mcp_discover")return "MCP_DISCOVER_RESULT";
  return "MCP_RPC_RESULT";
}
export function wireNeedsBody(route:string,status:number):boolean{
  return route==="token"||(route.startsWith("mcp_")&&route!=="mcp_get"&&status!==202&&status!==204&&status!==401&&status!==405);
}
/** Called on a response clone, never the client-owned stream. Only finite,
 * bounded JSON or SSE prefix is read. Timeout/cancellation is best effort. */
export async function inspectWireBody(route:string,response:Response):Promise<string>{
  const content=response.headers.get("content-type")?.toLowerCase()??"";
  if(!content.includes("application/json")&&!content.includes("text/event-stream"))return "WIRE_UNSUPPORTED_CONTENT";
  if(!response.body)return "WIRE_BODY_UNAVAILABLE";
  const reader=response.body.getReader(),decoder=new TextDecoder();
  let timer:ReturnType<typeof setTimeout>|undefined,bytes=0,raw="";
  try{
    const timeout=new Promise<"timeout">(resolve=>{timer=setTimeout(()=>resolve("timeout"),2000);});
    for(;;){
      const part=await Promise.race([reader.read(),timeout]);
      if(part==="timeout")return "WIRE_BODY_TIMEOUT";
      if(part.done)break;
      bytes+=part.value.byteLength;
      if(bytes>262144)return "WIRE_BODY_LIMIT";
      raw+=decoder.decode(part.value,{stream:true});
      if(content.includes("text/event-stream")){
        // Only complete SSE data events; skip empty/priming events.
        const frames=raw.split(/\r?\n\r?\n/);
        raw=frames.pop()??"";
        for(const frame of frames){
          const data=frame.split(/\r?\n/).filter(l=>l.startsWith("data:")).map(l=>l.slice(5).replace(/^ /,"")).join("\n");
          if(!data)continue;
          try{const message=JSON.parse(data);if(row(message).jsonrpc==="2.0"&&(Object.hasOwn(row(message),"result")||Object.hasOwn(row(message),"error")))return classifyWireJson(route,response.status,message);}catch{/* malformed event, continue bounded */}
        }
      }
    }
    raw+=decoder.decode();
    if(content.includes("text/event-stream"))return "WIRE_BODY_UNAVAILABLE";
    return classifyWireJson(route,response.status,JSON.parse(raw));
  }catch{return "WIRE_BODY_UNAVAILABLE";}
  finally{if(timer!==undefined)clearTimeout(timer);void reader.cancel().catch(()=>{});}
}
