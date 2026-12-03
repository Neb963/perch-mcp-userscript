import {startPerchMcpExtension,type BrowserPlatform} from "../../apps/extension/src/main.js";
// Only bundled by synthetic tests, never a packaged extension entrypoint.
declare const __fixturePlatform:Omit<BrowserPlatform,'operatorStop'>;
startPerchMcpExtension({...__fixturePlatform,async operatorStop(scope,workspace,action){
  const key='perch:operator-stop:'+scope+':'+workspace,store=__fixturePlatform.store;
  if(action==='read')return await store.get(key)===true;
  if(action==='clear')await store.delete(key);
  else await store.set(key,true);
  return false;
}});
