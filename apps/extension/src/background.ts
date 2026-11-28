import { FirefoxIndexedDbStore } from "./indexeddb-store.js";
import { installPrivilegedExtensionServices,
  type PrivilegedBrowser } from "./background-runtime.js";

/** Firefox MV2 event page. Only fixed, authenticated extension-internal
 * messages are accepted; no generic native/browser RPC or page bridge.
 */
declare const browser:PrivilegedBrowser & {
  browserAction:{
    onClicked:{addListener(listener:()=>void):void};
  };
  runtime:PrivilegedBrowser["runtime"] & {
    openOptionsPage():Promise<void>;
  };
};
installPrivilegedExtensionServices(browser,new FirefoxIndexedDbStore(indexedDB));
browser.browserAction.onClicked.addListener(()=>{
  void browser.runtime.openOptionsPage().catch(()=>{
    // The toolbar click cannot grant permissions or change provider state.
  });
});
