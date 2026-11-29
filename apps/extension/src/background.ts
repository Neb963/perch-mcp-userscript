import { FirefoxIndexedDbStore } from "./indexeddb-store.js";
import { openToolbar, type ToolbarTab } from "./toolbar.js";
import { installPrivilegedExtensionServices,
  type PrivilegedBrowser } from "./background-runtime.js";

/** Firefox MV2 event page. Only fixed, authenticated extension-internal
 * messages are accepted; no generic native/browser RPC or page bridge.
 */
declare const browser:PrivilegedBrowser & {
  browserAction:{
    onClicked:{addListener(listener:(tab?:ToolbarTab)=>void):void};
  };
  runtime:PrivilegedBrowser["runtime"] & {
    openOptionsPage():Promise<void>;
  };
};
installPrivilegedExtensionServices(browser,new FirefoxIndexedDbStore(indexedDB));
browser.browserAction.onClicked.addListener(tab=>{
  // Editor tasks open in the task-first console, not the legacy setup page.
  // Inactive/unready tabs fall back to the extension setup/approval page.
  void openToolbar(browser,tab).catch(()=>{
    // A toolbar navigation failure cannot change provider or extension state.
  });
});
