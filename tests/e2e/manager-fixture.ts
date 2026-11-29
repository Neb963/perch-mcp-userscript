import {mountManager} from '../../apps/extension/src/editor-manager.js';
const origin='https://gateway.example.invalid', installation='install';
const count=Number(new URL(location.href).searchParams.get('rows')??30);
const now=Date.now();
const workspaces=Array.from({length:count},(_,i)=>({id:'w-'+i,label:'Workspace '+String(i+1).padStart(2,'0')+(i===4?' · '+('long label '.repeat(20)):''),revision:1,contractVersion:2,bindingGeneration:1,assignmentGeneration:1,epoch:1,connectorId:'c-'+(i%10),permissions:['READ_SOURCE','WRITE_SOURCE'],paused:i===3,binding:{generatorId:'generator-'+i,slug:'synthetic-'+i,draftId:'',browserInstallationId:installation},observation:{epoch:1,dirty:i===3?undefined:false,observedAt:now}}));
const connectors=Array.from({length:10},(_,i)=>({id:'c-'+i,label:'Connector '+(i+1),revision:1,contractVersion:2,endpoint:origin+'/mcp/c-'+i,suspended:false,permissionCeiling:['READ_SOURCE']}));
const events=Array.from({length:20},(_,i)=>({operationId:'operation-'+i,workspaceId:'w-'+i,tool:i%2?'read':'write',phase:i===3?'UNKNOWN':'SUCCEEDED',timestamp:now,durationMs:i*2}));
const requests:string[]=[];
const handle=mountManager({synthetic:true,operatorUi:true,version:'0.3.0-synthetic',client:{
  configuration:()=>({origin,paired:true,browserInstallationId:installation,pairingInstanceId:'fixture'}),
  request:async(method,path)=>{requests.push(method+' '+path);if(method!=='GET')throw new Error('Fixture prohibits mutation');
    if(path.endsWith('/state'))return {revision:1,policyRevision:1,paused:false,version:'0.3.0',schemaVersion:1,assignmentContractVersion:2,rollout:{developmentContractV2Enabled:true,developmentContractV2ExecutionEnabled:true,binaryPayloadsEnabled:true,canonicalStorageMode:'native'}};
    if(path.endsWith('/workspaces'))return {items:workspaces,revision:1};
    if(path.endsWith('/connectors'))return {items:connectors,revision:1};
    if(path.endsWith('/activity'))return {items:events,revision:1};
    if(path.endsWith('/approvals'))return {items:[{id:'p1',kind:'oauth',code:'4821',digest:'a'.repeat(64),agentId:'c-1',audience:origin+'/mcp/c-1',clientId:'client-1',redirectUri:'https://client.example.invalid/oauth/callback',scope:['mcp'],permissionSnapshot:['READ_SOURCE'],expiresAt:now+60000,state:'pending',revision:1}],revision:1};
    if(path.endsWith('/legacy'))return {legacyWorkspaces:0,legacyConnectors:0,expectedRevision:1};
    return {items:[],revision:1};
  },
  health:async()=>({ok:true}),pair:async()=>{throw new Error('Offline fixture')},currentIdentity:async()=>({generatorId:'generator-1',slug:'synthetic-1',draftId:'',browserInstallationId:installation}),
  fetchHosts:async()=>['perchance.org','user.uploads.dev','assets.trusted.net'],setFetchHosts:async()=>{},copy:async()=>{},download:()=>{},pauseLocal:()=>{}
}});
Object.assign(window,{perchSynthetic:handle,perchFixtureRequests:requests});
void handle.open();
