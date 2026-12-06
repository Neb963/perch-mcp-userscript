// Test-only composition around the actual gateway. Never a release entrypoint.
import {AsyncLocalStorage} from 'node:async_hooks';
import measuredWorker, {Registry as MeasuredRegistry,Workspace as MeasuredWorkspace} from './optimization-runtime.js';
import type {DurableObjectState,DurableObjectStorage,ExecutionContext} from '@cloudflare/workers-types';
import { SqlRecords } from '../../apps/gateway/src/sql.js';
import { OperationKeys } from '../../apps/gateway/src/operation-keys.js';
import { OperationStore, operationReceiptDigest, versionedReceiptDigest, type StoredOperation } from '../../apps/gateway/src/operation-store.js';
import { MAX_PENDING_WORKSPACE_TERMINALS } from '../../apps/gateway/src/operation-limits.js';
import { ResourceLibrary, type ResourceInput } from '../../packages/resource-library/src/index.js';
import type {Env} from '../../apps/gateway/src/common.js';
import type {RegistryCore} from '../../apps/gateway/src/registry-core.js';

const clocks=new AsyncLocalStorage<number>();
const realNow=Date.now.bind(Date);
Date.now=()=>clocks.getStore()??realNow();
interface Plan {
  now?:number; sqlPattern?:string; sqlSkip:number; sqlFailures:number;
  sqlKey?:string;
  alarmFailures:number; sqlFaults:number; alarmFaults:number; starts:number;
  dropAckPath?:string; dropAcks:number; droppedAcks:number;
  failBeforePath?:string;
}
function stateWithFaults(state:DurableObjectState,plan:Plan):DurableObjectState {
  const sql=new Proxy(state.storage.sql,{get(target,key) {
    if(key==='exec')return (query:string,...args:(string|number|null|ArrayBuffer)[])=>{
      if(plan.sqlFailures>0&&(plan.sqlKey===undefined||args[0]===plan.sqlKey)&&
         new RegExp(plan.sqlPattern??'(?!)','i').test(query)) {
        if(plan.sqlSkip>0)plan.sqlSkip--;
        else {plan.sqlFailures--;plan.sqlFaults++;throw new Error('exceeded allowed rows written in durable objects free tier');}
      }
      return target.exec(query,...args);
    };
    const value=Reflect.get(target,key,target);
    return typeof value==='function'?value.bind(target):value;
  }});
  const storage=new Proxy(state.storage,{get(target,key) {
    if(key==='sql')return sql;
    if(key==='setAlarm')return (...args:Parameters<DurableObjectStorage['setAlarm']>)=>{
      if(plan.alarmFailures>0){plan.alarmFailures--;plan.alarmFaults++;throw new Error('fixture setAlarm unavailable');}
      return target.setAlarm(...args);
    };
    const value=Reflect.get(target,key,target);
    return typeof value==='function'?value.bind(target):value;
  }});
  return new Proxy(state,{get(target,key){
    if(key==='storage')return storage;
    const value=Reflect.get(target,key,target);
    return typeof value==='function'?value.bind(target):value;
  }});
}
type Inner=MeasuredRegistry|MeasuredWorkspace;
class FixtureObject {
  private readonly plan:Plan={sqlSkip:0,sqlFailures:0,alarmFailures:0,sqlFaults:0,alarmFaults:0,starts:1,dropAcks:0,droppedAcks:0};
  private readonly state:DurableObjectState;
  private inner:Inner;
  private legacySeed=false;
  private cumulativeMetrics:Record<string,number>={};
  private grantRevocation?: {beforeAuthorization: number; grantId: string; revision: number; adminCredential: string};
  private dispatchGate?:{arrived:boolean;afterAuthorization:boolean;waiting:Promise<void>;release:()=>void};
  constructor(state:DurableObjectState,private readonly env:Env,private readonly kind:'registry'|'workspace') {
    this.state=stateWithFaults(state,this.plan);
    this.inner=this.create();
  }
  private create():Inner {
    return this.kind==='registry'?new MeasuredRegistry(this.state,this.env):new MeasuredWorkspace(this.state,this.legacySeed?{...this.env,DEVELOPMENT_CONTRACT_V2_EXECUTION_ENABLED:'false'}:this.env);
  }
  async fetch(request:Request):Promise<Response> {
    const path=new URL(request.url).pathname;
    if(path==='/__fixture_dispatch_gate'&&this.kind==='registry'){
      const {action}=await request.json() as {action:string};
      if(action==='arm'||action==='arm-after-authorization'){
        let release!:()=>void;
        const waiting=new Promise<void>(resolve=>{release=resolve;});
        this.dispatchGate={arrived:false,afterAuthorization:action==='arm-after-authorization',waiting,release};
      }else if(action==='release'){
        this.dispatchGate?.release();
        this.dispatchGate=undefined;
      }
      return Response.json({arrived:this.dispatchGate?.arrived??false});
    }
    if(path==='/internal/dispatch'&&this.dispatchGate&&!this.dispatchGate.afterAuthorization){
      this.dispatchGate.arrived=true;
      await this.dispatchGate.waiting;
    }
    if(path==='/__fixture_grant_recovery'&&this.kind==='registry'){
      const {action,grantId}=await request.json() as {action:'snapshot'|'older-recovery';grantId?:string};
      const db=new SqlRecords(this.state.storage);
      if(action==='older-recovery')db.transaction(()=>{
        const core=db.get<RegistryCore>('core'),grant=db.get<Record<string,unknown>>('grant/'+grantId);
        if(core.credentialEpoch!==1||grant?.contractVersion!==2||grant.credentialEpoch!==1)
          throw new Error('The fixture needs an original v2 Grant before metadata repair.');
        db.put('core',{...core,credentialEpoch:2,recoveryHash:'a'.repeat(64)});
        for(let index=0;index<70;index++){
          const id='fixture-recovery-'+String(index).padStart(3,'0');
          db.put('grant/'+id,{id,agentId:grant.agentId,workspaceId:'',bindingRevision:0,permissions:grant.permissions,
            state:'active',clientId:'historical-fixture',expiresAt:null,audience:grant.audience,contractVersion:2,
            credentialEpoch:index===69?3:index===68?undefined:1,revision:1});
        }
      });
      const quotaTable=db.query("SELECT name FROM sqlite_master WHERE name='registry_grant_quota_v2'");
      const ids=[...(grantId?[grantId]:[]),...db.keys('grant/fixture-recovery-').map(key=>key.slice('grant/'.length))];
      return Response.json({core:db.get('core'),credentials:db.keys('credential-recovery/').map(key=>db.get(key)),
        grants:ids.map(id=>db.get('grant/'+id)),quota:quotaTable.length?db.query('SELECT key,phase,credential_epoch FROM registry_grant_quota_v2 ORDER BY key'):[]});
    }
    if(path==='/__fixture_grant_quota_history'&&this.kind==='registry'){
      const {action,deadline}=await request.json() as {action:'seed'|'status'|'legacy-write'|'legacy-due-write';deadline?:number};
      const db=new SqlRecords(this.state.storage),prefix='grant/fixture-quota-history-';
      if(action==='seed')db.transaction(()=>{
        for(let i=0;i<130;i++){
          const id='fixture-quota-history-'+String(i).padStart(3,'0');
          db.put('grant/'+id,{id,agentId:'history-only',workspaceId:'history-only',bindingRevision:1,
            state:'revoked',clientId:'history-only',permissions:[],expiresAt:Date.now()+86_400_000,revokedAt:Date.now(),revision:2});
        }
      });
      if(action==='legacy-write')db.transaction(()=>{
        const key='grant/fixture-legacy-active';
        const expiresAt=Date.now()+86_400_000;
        db.put(key,{id:'fixture-legacy-active',agentId:'history-only',workspaceId:'history-only',bindingRevision:1,
          state:'active',clientId:'history-only',permissions:[],expiresAt,revision:1});
        // Model the earlier compatible reader consuming its own independent hint.
        db.query("INSERT INTO registry_entity_v1 VALUES(?,'grant',?,?,'history-only','active',0,NULL,NULL)",key,expiresAt,expiresAt);
        db.query('DELETE FROM registry_dirty_v1 WHERE key=?',key);
      });
      if(action==='legacy-due-write'&&typeof deadline==='number'&&Number.isSafeInteger(deadline))db.transaction(()=>{
        const consents=[['fixture-older-provisional',1],['fixture-epoch-unverified',2]] as const;
        for(const [id,epoch] of consents){
          const key='grant/'+id;
          db.put(key,{id,agentId:'history-only',workspaceId:'',bindingRevision:0,contractVersion:2,credentialEpoch:epoch,
            state:'active',clientId:'history-only',permissions:[],expiresAt:null,authorizationReservationExpiresAt:deadline,revision:1});
          // Earlier compatible writers maintain their known projections and consume both their hints.
          db.query("INSERT INTO registry_entity_v1 VALUES(?,'grant',?,?,'','active',0,NULL,NULL)",key,deadline,deadline);
          db.query("INSERT INTO registry_grant_quota_v2 VALUES(?,'provisional',?,?)",key,deadline,epoch);
          db.query('DELETE FROM registry_dirty_v1 WHERE key=?',key);
          db.query('DELETE FROM registry_grant_quota_dirty_v2 WHERE key=?',key);
        }
      });
      const cursorTable=db.query("SELECT name FROM sqlite_master WHERE name='registry_grant_quota_progress_v2'");
      const progress=cursorTable.length?db.query<{cursor:string|null}>('SELECT cursor FROM registry_grant_quota_progress_v2 WHERE id=1')[0]:undefined;
      const dueTable=db.query("SELECT name FROM sqlite_master WHERE name='registry_grant_due_progress_v3'");
      const due=dueTable.length?{
        cursor:db.query<{cursor:string|null}>('SELECT cursor FROM registry_grant_due_progress_v3 WHERE id=1')[0]!.cursor,
        projected:db.query<{count:number}>('SELECT count(*) AS count FROM registry_grant_due_v3')[0]!.count,
        dirty:db.query<{count:number}>('SELECT count(*) AS count FROM registry_grant_due_dirty_v3')[0]!.count,
      }:null;
      const records=db.keys(prefix).map(key=>db.get(key));
      const hash=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(JSON.stringify(records)));
      return Response.json({count:records.length,cursor:progress?.cursor??null,ready:progress?.cursor===null,
        due,digest:Array.from(new Uint8Array(hash),byte=>byte.toString(16).padStart(2,'0')).join('')});
    }
    if(path==='/__fixture_finite_v2_grant'&&this.kind==='registry'){
      const {grantId,expiresAt}=await request.json() as {grantId:string;expiresAt:number};
      if(!/^[a-f0-9-]{36}$/.test(grantId)||!Number.isSafeInteger(expiresAt))throw Error('Invalid synthetic Grant fixture');
      const db=new SqlRecords(this.state.storage),key='grant/'+grantId;
      db.transaction(()=>{
        const grant=db.get<Record<string,unknown>>(key);
        if(grant?.contractVersion!==2||grant.state!=='active')throw Error('Only an active synthetic v2 Grant is eligible');
        db.put(key,{...grant,expiresAt});
      });
      return Response.json({updated:true});
    }
    if(path==='/__fixture_grant_lifecycle_phase'&&this.kind==='registry'){
      const {grantId,phase}=await request.json() as {grantId:string;phase:'provisional'|'undated'|'exchanging'|'pre-hook'};
      if(!/^[a-f0-9-]{36}$/.test(grantId)||!['provisional','undated','exchanging','pre-hook'].includes(phase))
        throw Error('Invalid synthetic Grant lifecycle fixture.');
      const db=new SqlRecords(this.state.storage),key='grant/'+grantId;
      db.transaction(()=>{
        const grant=db.get<Record<string,unknown>>(key);
        if(grant?.contractVersion!==2||grant.state!=='active')throw Error('An existing synthetic v2 Grant is required.');
        const {sdkGrantId:_,sdkTokenGeneration:_seal,sdkTokenSealedAt:_sealedAt,sdkReconcileAt:_reconcile,
          authorizationCodeExpiresAt:_code,authorizationReservationExpiresAt:_reservation,...identity}=grant;
        const expiry=realNow()+60_000;
        db.put(key,{...identity,authorizationCodeExchangeStarted:phase==='exchanging'||phase==='pre-hook',
          ...(phase==='provisional'?{authorizationCodeExpiresAt:expiry}:{}),
          ...(phase==='provisional'||phase==='exchanging'?{authorizationReservationExpiresAt:expiry}:{})});
      });
      return Response.json({updated:true});
    }
    if(path==='/__fixture_key_alarm'&&this.kind==='workspace'){
      const {retainUntil}=await request.json() as {retainUntil:number};
      const issued=retainUntil-7*86400000;
      const db=new SqlRecords(this.state.storage),keys=new OperationKeys(db);
      db.transaction(()=>keys.add('fixture-scope','k2.'+issued+'.'+crypto.randomUUID(),
        'a'.repeat(64),'retention-fixture',issued));
      return Response.json({seeded:true});
    }
    if(path==='/__fixture_retention_clock'&&this.kind==='workspace'){
      const {operationId}=await request.json() as {operationId:string};
      if(!/^[A-Za-z0-9_-]{1,128}$/.test(operationId))throw Error('Fixture needs an exact operation');
      const journal=new OperationStore<StoredOperation&{terminalDeliveryAccepted?:unknown}>(new SqlRecords(this.state.storage),'legacy');
      const row=journal.get('operation/'+operationId);
      return Response.json(row?{createdAt:row.createdAt,terminalAt:row.terminalAt,terminalNotified:row.terminalNotified,
        terminalDeliveryAccepted:row.terminalDeliveryAccepted}:null);
    }
    if(path==='/__fixture_terminal_backlog'&&this.kind==='workspace'){
      const {seedFrom}=await request.json() as {seedFrom?:string};
      const db=new SqlRecords(this.state.storage);
      const journal=new OperationStore<StoredOperation&{operationId:string;terminalCanonicalDigest?:string;terminalNoticeVersion?:1}>(db,'legacy');
      if(seedFrom!==undefined)db.transaction(()=>{
        const source=journal.get('operation/'+seedFrom);
        if(source?.tool!=='read'||source.phase!=='SUCCEEDED'||!source.terminalNotified)
          throw new Error('Fixture requires an acknowledged read terminal.');
        const {terminalNoticeVersion:_,...historical}=source;
        let sequence=db.get<number>('sequence',0);
        for(let index=0;index<=MAX_PENDING_WORKSPACE_TERMINALS;index++){
          const operationId=crypto.randomUUID();
          const result={operationId,status:'SUCCEEDED',effectState:'NONE'};
          journal.put('operation/'+operationId,{...historical,operationId,result,sequence:++sequence,terminalNotified:false,
            terminalResultDigest:operationReceiptDigest(result),terminalCanonicalDigest:versionedReceiptDigest(result)});
        }
        db.put('sequence',sequence);
      });
      return Response.json({pending:journal.pendingExists(),full:journal.pendingFull()});
    }
    if(path==='/__fixture_predecessor_observations'&&this.kind==='workspace'){
      const {operationId,action}=await request.json() as {operationId:string;action:'seed'|'inspect'};
      if(!/^[a-f0-9-]{36}$/.test(operationId))throw Error('Fixture needs an exact Operation');
      const db=new SqlRecords(this.state.storage);
      const journal=new OperationStore<StoredOperation&{operationId:string;mutating:boolean;evidenceReserved?:true}>(db,'legacy');
      const key='operation/'+operationId;
      const original=journal.get(key);
      if(!original||original.phase!=='UNKNOWN'||!original.terminalNotified)
        throw Error('Fixture needs a notified uncertain terminal receipt');
      if(action==='seed')db.transaction(()=>{
        for(let index=0;index<19;index++){
          const historicalId='predecessor-'+String(index).padStart(2,'0');
          const {result,terminalResultDigest:_,evidenceReserved:__,...row}=original;
          journal.put('operation/'+historicalId,{...row,operationId:historicalId,mutating:false,
            result:{...(result as object),operationId:historicalId},
            ...(index===0||index===18?{lateObservation:{
              operationId:historicalId,status:'SUCCEEDED',effectState:'NONE',data:{text:'補足\u0000😀'},
            }}:{})});
        }
      });
      const copies=db.query("SELECT name FROM sqlite_master WHERE name='operation_evidence_entry_v1'").length
        ?db.query("SELECT operationId,body FROM operation_evidence_entry_v1 WHERE operationId IN ('predecessor-00','predecessor-18') ORDER BY operationId")
        :[];
      return Response.json({first:journal.get('operation/predecessor-00'),last:journal.get('operation/predecessor-18'),copies});
    }
    if(path==='/__fixture_exposure'&&this.kind==='workspace'){
      const {operationId,predecessor}=await request.json() as {operationId:string;predecessor?:boolean};
      if(!/^[a-f0-9-]{36}$/.test(operationId))throw Error('Fixture needs an exact operation');
      const journal=new OperationStore(new SqlRecords(this.state.storage),'legacy');
      const key='operation/'+operationId,row=journal.get(key) as ReturnType<typeof journal.get>&{
        effectRisk?:string;dispatchExposure?:string};
      if(!row)throw Error('Fixture Operation is unavailable');
      if(predecessor){
        if(row.phase!=='ADMITTED')throw Error('Fixture Operation has progressed');
        const {dispatchExposure:_,effectRisk:__,...legacy}=row;
        journal.put(key,legacy);
      }
      return Response.json({effectRisk:row.effectRisk,dispatchExposure:row.dispatchExposure});
    }
    if(path==='/__fixture_dispatch_hold'&&this.kind==='workspace'){
      const {settledOperationId}=await request.json() as {settledOperationId:string};
      if(!/^[a-f0-9-]{36}$/.test(settledOperationId))throw Error('Fixture needs an exact settled Operation');
      const db=new SqlRecords(this.state.storage);
      const journal=new OperationStore<StoredOperation&{operationId:string;mutating:boolean;evidenceReserved?:true}>(db,'legacy');
      db.transaction(()=>{
        const original=journal.get('operation/'+settledOperationId);
        if(original?.tool!=='read'||original.phase!=='SUCCEEDED'||!original.terminalNotified)
          throw Error('Fixture requires an acknowledged read terminal.');
        const {evidenceReserved:_,...row}=original;
        const operationId=crypto.randomUUID(),sequence=db.get<number>('sequence',0)+1;
        const result={operationId,status:'UNKNOWN',effectState:'POSSIBLE'};
        journal.put('operation/'+operationId,{...row,operationId,sequence,phase:'UNKNOWN',tool:'write',
          mutating:true,effectRisk:'MUTATION',result,terminalResultDigest:operationReceiptDigest(result)});
        db.put('sequence',sequence);
      });
      return Response.json({holds:journal.holds()});
    }
    if(path==='/__fixture_hold_proof'&&this.kind==='workspace'){
      const {operationId,restoreArgs}=await request.json() as {operationId:string;restoreArgs?:Record<string,unknown>};
      if(!/^[a-f0-9-]{36}$/.test(operationId))throw Error('Fixture needs an exact Operation');
      const journal=new OperationStore(new SqlRecords(this.state.storage),'legacy');
      const key='operation/'+operationId,row=journal.get(key);
      if(!row||row.tool!=='read')throw Error('Fixture needs a read Operation');
      if(restoreArgs===undefined){
        if(row.phase!=='ADMITTED'||!row.args)throw Error('Fixture needs the immutable admission arguments');
        return Response.json({args:row.args});
      }
      if(row.phase!=='UNKNOWN'||!row.terminalNotified)throw Error('Fixture needs an acknowledged uncertain receipt');
      // Simulate an older authority that kept its original immutable arguments.
      journal.put(key,{...row,args:restoreArgs});
      return Response.json({restored:true});
    }
    if(path==='/__fixture_hold_proof'&&this.kind==='registry'){
      const {operationId,workspaceId,scenario}=await request.json() as {operationId:string;workspaceId:string;scenario:unknown};
      if(![operationId,workspaceId].every(value=>/^[A-Za-z0-9_-]{1,128}$/.test(value))||!['conflicting-segment','missing-witness'].includes(String(scenario)))
        throw Error('Fixture needs an exact terminal notice and scenario');
      const db=new SqlRecords(this.state.storage),key='terminal-notice/'+workspaceId+'/'+operationId;
      const row=db.get<{dispatchWitness?:{permit:Record<string,unknown>}}>(key);
      if(!row?.dispatchWitness)throw Error('Fixture needs the consumed permit');
      if(scenario==='conflicting-segment')row.dispatchWitness.permit.segments=[{sequence:0,kind:'source-publication',digest:'a'.repeat(64)}];
      else delete row.dispatchWitness;
      db.put(key,row);
      return Response.json({seeded:true});
    }
    if(path==='/__fixture_reservation'&&this.kind==='registry'){
      const {generatorId,operationId,workspaceId}=await request.json() as {generatorId:string;operationId:string;workspaceId:string};
      if(![generatorId,operationId,workspaceId].every(value=>/^[A-Za-z0-9_-]{1,128}$/.test(value)))
        throw Error('Fixture needs exact reservation scope');
      const db=new SqlRecords(this.state.storage);
      return Response.json({reservation:db.get('reservation/'+generatorId)??null,
        notice:db.get('terminal-notice/'+workspaceId+'/'+operationId)??null,
        terminalFrontier:db.get('terminal-frontier/v1/'+workspaceId)??null,
        permit:db.get('permit/'+operationId)??null});
    }
    if(path==='/__fixture_competing_writer'&&this.kind==='registry'){
      const {generatorId,operationId,action}=await request.json() as {generatorId:string;operationId:string;action:string};
      if(![generatorId,operationId].every(value=>/^[A-Za-z0-9_-]{1,128}$/.test(value))||!['hold','release'].includes(action))
        throw Error('Fixture needs an exact synthetic competing reservation.');
      const db=new SqlRecords(this.state.storage),key='reservation/'+generatorId;
      db.transaction(()=>{
        const existing=db.get<{operationId:string;workspaceId:string}>(key);
        if(action==='hold'){
          if(existing)throw Error('The competing fixture may not replace an existing reservation.');
          db.put(key,{workspaceId:'fixture-competing-workspace',operationId,epoch:1});
        }else{
          if(existing?.workspaceId!=='fixture-competing-workspace'||existing.operationId!==operationId)
            throw Error('The competing fixture may only release its original reservation.');
          db.delete(key);
        }
      });
      return Response.json({ok:true});
    }
    if(path==='/__fixture_resolution_record'&&this.kind==='registry'){
      const {workspaceId,operationId}=await request.json() as {workspaceId:string;operationId:string};
      if(![workspaceId,operationId].every(value=>/^[A-Za-z0-9_-]{1,128}$/.test(value)))
        throw Error('Fixture needs an exact resolution identity.');
      return Response.json({record:new SqlRecords(this.state.storage).get('resolution/'+workspaceId+'/'+operationId)??null});
    }
    if(path==='/__fixture_seed_library'&&request.method==='POST'&&this.kind==='registry') {
      const body=await request.json() as {resources:ResourceInput[]};
      const lib=new ResourceLibrary();
      for(const resource of body.resources)await lib.publish(resource,'absent');
      new SqlRecords(this.state.storage).put('library',lib.snapshot());
      return Response.json({seeded:body.resources.length,revision:lib.revision});
    }
    // Test-only cutover: seed a pre-v2 in-flight operation in the actual durable store,
    // then reopen the same state under the real enabled-v2 configuration.
    if(path==='/__fixture_legacy_seed'&&request.method==='POST'&&this.kind==='workspace') {
      const body=await request.json() as {enabled:boolean};
      if(typeof body.enabled!=='boolean')return new Response(null,{status:400});
      this.legacySeed=body.enabled;this.inner=this.create();
      return Response.json({enabled:this.legacySeed});
    }
    if(path==='/__fixture_faults') {
      if(request.method==='POST') {
        const body=await request.json() as Partial<Plan>&{clearAlarm?:boolean};
        if(body.clearAlarm===true)await this.state.storage.deleteAlarm();
        if(body.now!==undefined)this.plan.now=body.now;
        if(body.sqlPattern!==undefined)this.plan.sqlPattern=body.sqlPattern;
        this.plan.sqlKey=body.sqlKey;
        this.plan.sqlSkip=body.sqlSkip??0;
        this.plan.sqlFailures=body.sqlFailures??0;
        this.plan.alarmFailures=body.alarmFailures??0;
        this.plan.dropAckPath=body.dropAckPath;this.plan.dropAcks=body.dropAcks??0;
        this.plan.failBeforePath=body.failBeforePath;
      }
      return Response.json(this.plan);
    }
    if(path==='/__fixture_metrics') {
      const current=await (await this.inner.fetch(request)).json() as Record<string,number>;
      return Response.json(Object.fromEntries(Object.entries(current).map(([key,value])=>[key,value+(this.cumulativeMetrics[key]??0)])));
    }
    if(path==='/__fixture_restart') {
      const current=await (await this.inner.fetch(new Request('https://internal/__fixture_metrics'))).json() as Record<string,number>;
      for(const [key,value] of Object.entries(current))this.cumulativeMetrics[key]=(this.cumulativeMetrics[key]??0)+value;
      this.inner=this.plan.now===undefined?this.create():clocks.run(this.plan.now,()=>this.create());this.plan.starts++;
      return Response.json({starts:this.plan.starts});
    }
    if(path==='/__fixture_alarm_if_due') {
      const deadline=await this.state.storage.getAlarm();
      const now=this.plan.now??realNow();
      if(deadline===null||deadline>now)return Response.json({fired:false,deadline});
      // Platform alarm delivery consumes its deadline before the callback.
      // This scheduler action is fixture administration, not a product call.
      await this.state.storage.deleteAlarm();
      try {await this.alarm();return Response.json({fired:true,deadline});}
      catch{return Response.json({fired:true,failed:true,deadline},{status:503});}
    }
    if(path==='/__fixture_alarm') {
      try {await this.alarm();return Response.json({ok:true});}
      catch{return Response.json({ok:false},{status:503});}
    }
    if (path === '/__fixture_revoke_before_authorization' && this.kind === 'registry') {
      if (request.method === 'POST') {
        this.grantRevocation = await request.json() as NonNullable<FixtureObject['grantRevocation']>;
      }
      return Response.json({armed: this.grantRevocation !== undefined});
    }
    if(path===this.plan.failBeforePath){
      this.plan.failBeforePath=undefined;
      return Response.json({code:'GATEWAY_DEGRADED',message:'Synthetic authority write unavailable'},{status:503});
    }
    const revocation = this.grantRevocation;
    if (path === '/internal/authorize' && revocation && --revocation.beforeAuthorization === 0) {
      this.grantRevocation = undefined;
      const revoke = await this.inner.fetch(new Request(
        'https://internal/api/v1/admin/grants/' + revocation.grantId + '/revoke', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json', Authorization: 'Bearer ' + revocation.adminCredential,
            'Idempotency-Key': crypto.randomUUID(),
          },
          body: JSON.stringify({expectedRevision: revocation.revision}),
        },
      ));
      if (!revoke.ok) throw new Error('Synthetic Registry revocation failed.');
    }
    const run=()=>this.inner.fetch(request);
    const response=await (this.plan.now===undefined?run():clocks.run(this.plan.now,run));
    if(path==='/internal/dispatch'&&response.ok&&this.dispatchGate?.afterAuthorization){
      this.dispatchGate.arrived=true;
      await this.dispatchGate.waiting;
    }
    if(response.ok&&path===this.plan.dropAckPath&&this.plan.dropAcks>0) {
      this.plan.dropAcks--;this.plan.droppedAcks++;
      return Response.json({code:'GATEWAY_DEGRADED',message:'Synthetic lost acknowledgement'},{status:503});
    }
    return response;
  }
  async alarm():Promise<void> {
    const run=()=>this.inner.alarm();
    return this.plan.now===undefined?run():clocks.run(this.plan.now,run);
  }
}
export class Registry extends FixtureObject {
  constructor(state:DurableObjectState,env:Env){super(state,env,'registry');}
}
export class Workspace extends FixtureObject {
  constructor(state:DurableObjectState,env:Env){super(state,env,'workspace');}
}
export default {
  async fetch(request:Request,env:Env,ctx:ExecutionContext):Promise<Response>{
    const url=new URL(request.url),fault=request.headers.get('X-Synthetic-Token-Persistence-Fault');
    if(url.pathname!=='/token'||!fault)return measuredWorker.fetch(request,env,ctx);
    const boundary=/^(before|after)-(grant|token)$/.exec(fault);
    if(!boundary)throw new Error('Unrecognized synthetic OAuth persistence boundary.');
    const [_,when,kind]=boundary,kv=env.OAUTH_KV;
    let injected=false;
    const storage=new Proxy(kv,{get(target,key){
      if(key==='put')return async (...args:Parameters<typeof kv.put>)=>{
        const selected=!injected&&args[0].startsWith(kind+':');
        if(selected){
          injected=true;
          if(when==='before')throw new Error('Synthetic OAuth KV put unavailable.');
        }
        await target.put(...args);
        if(selected)throw new Error('Synthetic OAuth KV acknowledgement unavailable.');
      };
      const value=Reflect.get(target,key,target);
      return typeof value==='function'?value.bind(target):value;
    }});
    const response=await measuredWorker.fetch(request,{...env,OAUTH_KV:storage},ctx);
    if(!injected)throw new Error('The requested synthetic OAuth storage boundary was not reached.');
    return response;
  },
};
