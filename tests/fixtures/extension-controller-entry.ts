import {startPerchMcpExtension,type BrowserPlatform} from "../../apps/extension/src/main.js";
import type {WorkspaceTransitionReceipt} from '../../apps/extension/src/editor-manager.js';
import {GatewayTransport} from '../../apps/extension/src/transport.js';
// Only bundled by synthetic tests, never a packaged extension entrypoint.
declare const __fixturePlatform:Omit<BrowserPlatform,'gateway'|'operatorStop'|'operatorTransition'>;
startPerchMcpExtension({...__fixturePlatform,gateway:new GatewayTransport(__fixturePlatform.store),async operatorStop(scope,workspace,action){
  const key='perch:operator-stop:'+scope+':'+workspace,store=__fixturePlatform.store;
  if(action==='read')return await store.get(key)===true;
  if(action==='clear')await store.delete(key);
  else await store.set(key,true);
  return false;
},async operatorTransition(scope,command){
  const prefix='perch:manager-transition:'+scope+':',store=__fixturePlatform.store;
  if(command.action==='list'){
    const keys=(await store.list()).filter(key=>key.startsWith(prefix)).sort();
    const entries=await Promise.all(keys.map(key=>store.get<WorkspaceTransitionReceipt>(key)));
    return entries.filter((entry):entry is WorkspaceTransitionReceipt=>entry!==undefined);
  }
  if(command.action==='retain')await store.set(prefix+command.receipt.key,command.receipt);
  else await store.delete(prefix+command.id);
  return [];
}});
