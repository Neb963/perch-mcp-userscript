/** Read the isolated Firefox content window's page wrapper; never fall back
 * to the privileged window or export extension capabilities into the page. */
export function resolveNativePageRealm(isolatedWindow:unknown):unknown {
  if(isolatedWindow===null || (typeof isolatedWindow!=="object" && typeof isolatedWindow!=="function"))
    return undefined;
  try {
    const page=(isolatedWindow as {wrappedJSObject?:unknown}).wrappedJSObject;
    return page!==null && (typeof page==="object" || typeof page==="function") && page!==isolatedWindow
      ?page:undefined;
  } catch { return undefined; }
}
