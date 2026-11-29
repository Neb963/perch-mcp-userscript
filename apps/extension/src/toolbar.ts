import { OPEN_MANAGER_MESSAGE } from "./protocol.js";

export interface ToolbarTab { id?: number; url?: string }
export interface ToolbarBrowser {
  tabs: { sendMessage(tabId:number, message:unknown,
    options:{frameId:number}):Promise<unknown> };
  runtime: { openOptionsPage():Promise<void> };
}

/** Toolbar click opens the operator console in an active Perchance tab.
 * The Options page is only for activation/pairing when no editor is ready.
 * A response is accepted only from the requested top-frame message.
 */
export async function openToolbar(api:ToolbarBrowser,
    tab:ToolbarTab|undefined):Promise<"EDITOR"|"OPTIONS"> {
  let supported=false;
  if(Number.isSafeInteger(tab?.id) && (tab!.id??-1)>=0 && typeof tab?.url==="string") {
    try {
      const url=new URL(tab.url);
      supported=url.origin==="https://perchance.org" &&
        !/^\/(?:ai-agent|upload|login|signup)(?:\/|$)/.test(url.pathname);
    } catch { supported=false; }
  }
  if(supported) {
    const requestId=crypto.randomUUID();
    try {
      const reply=await api.tabs.sendMessage(tab!.id!,{
        type:OPEN_MANAGER_MESSAGE,requestId,
      },{frameId:0});
      if(reply && typeof reply==="object" && !Array.isArray(reply)) {
        const value=reply as {ok?:unknown;requestId?:unknown};
        if(value.ok===true && value.requestId===requestId)return "EDITOR";
      }
    } catch { /* Unavailable or inactive editor: open setup page. */ }
  }
  await api.runtime.openOptionsPage();
  return "OPTIONS";
}
