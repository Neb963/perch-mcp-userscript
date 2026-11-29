/** Fixed vocabulary only. Never retain raw OAuth responses, tokens, state,
 * client IDs, URLs, JSON-RPC IDs, tool arguments, results or error messages.
 * Response observation is bounded and runs outside delivery. */
export const WIRE_CODES = [
  "TOKEN_ERROR_INVALID_GRANT","TOKEN_ERROR_INVALID_CLIENT","TOKEN_ERROR_INVALID_REQUEST",
  "TOKEN_ERROR_INVALID_SCOPE","TOKEN_ERROR_INVALID_TARGET","TOKEN_ERROR_UNSUPPORTED_GRANT",
  "TOKEN_ERROR_UNAUTHORIZED_CLIENT","TOKEN_ERROR_TEMPORARY","TOKEN_ERROR_OTHER",
  "TOKEN_RESPONSE_INVALID","MCP_AUTH_MISSING","MCP_AUTH_REJECTED",
  "MCP_STATELESS_GET_UNSUPPORTED","MCP_RPC_INVALID_REQUEST","MCP_RPC_METHOD_NOT_FOUND",
  "MCP_RPC_INVALID_PARAMS","MCP_RPC_INTERNAL","MCP_RPC_PARSE_ERROR","MCP_RPC_OTHER_ERROR",
  "MCP_RPC_INVALID_ENVELOPE","MCP_RPC_RESULT","MCP_DISCOVER_RESULT","MCP_TOOLS_19",
  "MCP_TOOLS_EMPTY","MCP_TOOLS_OTHER_COUNT","MCP_INIT_2025_03_26","MCP_INIT_2025_06_18",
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
      result.tools.length===0?"MCP_TOOLS_EMPTY":"MCP_TOOLS_OTHER_COUNT":"MCP_RPC_INVALID_ENVELOPE";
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
