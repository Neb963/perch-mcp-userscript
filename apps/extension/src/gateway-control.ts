import {z} from 'zod/v4';
import {isCanonicalUuid} from '../../../packages/contracts/src/uuid.js';
import {BrowserError,type KeyValueStore} from './native-types.js';
import {authorizeStorageSender,type ExtensionRuntime,type ExtensionSender} from './state-broker.js';
import {GatewayTransport,TransportError,gatewayNotifications,transportDiagnosticRoute,type GatewaySessionTransport} from './transport.js';

const CHANNEL='PERCH_GATEWAY_CONTROL_V1';
const identity=z.string().refine(value=>isCanonicalUuid(value,4));
const managementMethod=z.enum(['GET','POST','PATCH','PUT','DELETE']);
const actionOptions=z.strictObject({timeoutMs:z.number().int().min(1).max(60_000).optional(),
  idempotencyKey:z.string().regex(/^[A-Za-z0-9_-]{1,128}$/).optional(),keepalive:z.boolean().optional()});
const command=z.discriminatedUnion('action',[
  z.strictObject({action:z.literal('initialize')}),
  z.strictObject({action:z.literal('installation')}),
  z.strictObject({action:z.literal('writer-fence')}),
  z.strictObject({action:z.literal('health'),origin:z.string().max(2048).optional()}),
  z.strictObject({action:z.literal('pair'),origin:z.string().max(2048),secret:z.string().min(43).max(256)}),
  z.strictObject({action:z.literal('recover'),origin:z.string().max(2048),secret:z.string().min(43).max(256)}),
  z.strictObject({action:z.literal('management'),method:managementMethod,
    path:z.string().max(1200),body:z.unknown().optional(),options:actionOptions.optional()}),
  z.strictObject({action:z.literal('tab'),path:z.string().max(1200),body:z.unknown(),
    lease:z.string().min(32).max(1024).optional(),options:actionOptions.optional()}),
  z.strictObject({action:z.literal('export')}),
  z.strictObject({action:z.literal('suggest-origin'),origin:z.string().max(2048)}),
  z.strictObject({action:z.literal('disconnect')}),
  z.strictObject({action:z.literal('bootstrap-failure'),stage:z.string().regex(/^[A-Z][A-Z0-9_]{1,47}$/),
    code:z.string().regex(/^[A-Z][A-Z0-9_]{1,47}$/)}),
]);
const executeRequest=z.strictObject({type:z.literal(CHANNEL),requestId:identity,expectedInstance:identity.optional(),command});
const cancelRequest=z.strictObject({type:z.literal(CHANNEL),requestId:identity,cancel:z.literal(true)});

type Command=z.input<typeof command>;
type Configuration=ReturnType<GatewayTransport['configuration']>;
type Diagnostics=ReturnType<GatewayTransport['diagnostics']>;
type NetworkOptions=NonNullable<Parameters<GatewayTransport['tab']>[3]>;
type SenderCheck=(sender:ExtensionSender)=>Promise<boolean>;
const scopedActions=new Set<Command['action']>(['writer-fence','management','tab','export','disconnect','recover','pair']);
const pairingActions=new Set<Command['action']>(['pair','recover','disconnect']);
const diagnosticActions:Partial<Record<Command['action'],{route:string;method:string}>>={
  'writer-fence':{route:'/live',method:'GET'},health:{route:'/health',method:'GET'},
  pair:{route:'/api/v1/admin/pair',method:'POST'},recover:{route:'/api/v1/admin/recover',method:'POST'},
  export:{route:'/api/v1/admin/resources/export',method:'GET'},'bootstrap-failure':{route:'/local/bootstrap',method:'STATE'},
};

function safeFailure(error:unknown):{code:string;status:number;message:string;traceId?:string;
  retryAfter?:number;connectivityRetryable?:boolean}{
  if(!(error instanceof TransportError))return {code:'GATEWAY_UNAVAILABLE',status:0,message:'Gateway request could not be verified.'};
  return {code:/^[A-Z][A-Z0-9_]{1,63}$/.test(error.code)?error.code:'INVALID_RESPONSE',status:error.status,
    message:error.message,traceId:error.traceId,retryAfter:error.connectivityRetryAfterSeconds,
    connectivityRetryable:error.connectivityRetryable};
}

/** Fixed Gateway actions for verified isolated editors. Pairing credentials stay in the background. */
export function installGatewayControl(runtime:ExtensionRuntime,store:KeyValueStore,verify:SenderCheck,
  onPairingChange:()=>void,fetcher?:typeof fetch):void {
  const gateway=new GatewayTransport(store,fetcher,undefined,'firefox-background');
  const active=new Map<string,AbortController>();
  let initializing:Promise<void>|undefined,pairingBusy=false;
  runtime.onMessage.addListener((raw,sender)=>{
    if(!raw||typeof raw!=='object'||(raw as {type?:unknown}).type!==CHANNEL)return undefined;
    const suppliedId=identity.safeParse((raw as {requestId?:unknown}).requestId);
    const requestId=suppliedId.success?suppliedId.data:null;
    if(!authorizeStorageSender(sender,runtime.id))return Promise.resolve({ok:false,requestId,error:{code:'SENDER_DENIED',status:0}});
    const senderKey=sender.tab!.id+':'+sender.documentId+':';
    const cancel=cancelRequest.safeParse(raw);
    if(cancel.success){
      active.get(senderKey+cancel.data.requestId)?.abort();
      return Promise.resolve({ok:true,requestId});
    }
    const parsed=executeRequest.safeParse(raw);
    if(!parsed.success)return Promise.resolve({ok:false,requestId,error:{code:'INVALID_INPUT',status:0}});
    const key=senderKey+parsed.data.requestId;
    if(active.has(key)||active.size>=256)return Promise.resolve({ok:false,requestId,error:{code:'NATIVE_CONFLICT',status:0}});
    const controller=new AbortController();
    active.set(key,controller);
    const task=parsed.data.command;
    return (async()=>{
      let exclusive=false;
      try{
        if(!await verify(sender))throw new TransportError('SENDER_DENIED','The current editor document could not be verified.');
        initializing??=gateway.initialize().catch(error=>{initializing=undefined;throw error;});
        try{await initializing;}catch(error){
          if(task.action!=='recover'&&task.action!=='health'&&task.action!=='installation')throw error;
        }
        if(controller.signal.aborted)throw new TransportError('CANCELLED','The Gateway action was cancelled.');
        if(scopedActions.has(task.action)&&gateway.configuration().pairingInstanceId!==parsed.data.expectedInstance)
          throw new TransportError('PAIRING_APPROVAL_REQUIRED','The Gateway pairing changed. Refresh verified pairing before continuing.');
        if(pairingActions.has(task.action)){
          if(pairingBusy)throw new TransportError('NATIVE_CONFLICT','Another pairing action is still settling.');
          pairingBusy=exclusive=true;
        }
        const gatewayOriginAtDispatch=gateway.configuration().origin;
        let value:unknown;
        switch(task.action){
          case 'initialize':break;
          case 'installation':value=await gateway.installationId();break;
          case 'writer-fence':await gateway.requireXpiWriterFence();break;
          case 'health':value=await gateway.health(task.origin);break;
          case 'pair':await gateway.pair(task.origin,task.secret);break;
          case 'recover':await gateway.recover(task.origin,task.secret);break;
          case 'management':{
            const route=decodeURIComponent(new URL(task.path,'https://validation.invalid').pathname);
            if(!(route.startsWith('/api/v1/admin/')||route.startsWith('/api/v1/approval/'))||
                route==='/api/v1/admin/pair'||route==='/api/v1/admin/recover')
              throw new TransportError('PATH_DENIED','This management route requires a dedicated Gateway action.');
            value=await gateway.request(task.method,task.path,task.body,{...task.options,signal:controller.signal});
            break;
          }
          case 'tab':value=await gateway.tab(task.path,task.body,task.lease,{...task.options,signal:controller.signal});break;
          case 'export':value=await gateway.exportResources();break;
          case 'suggest-origin':await gateway.importSettingsOrigin(task.origin);break;
          case 'disconnect':await gateway.disconnect();break;
          case 'bootstrap-failure':gateway.recordBootstrapFailure(task.stage,task.code);break;
        }
        if(exclusive)onPairingChange();
        const senderStillVerified=await verify(sender).catch(()=>false);
        const pairingChanged=!exclusive&&scopedActions.has(task.action)&&
          gateway.configuration().pairingInstanceId!==parsed.data.expectedInstance;
        const unpublishedClaim=task.action==='tab'&&task.path==='/api/v1/tab/claim'&&task.lease===undefined;
        if(!senderStillVerified||pairingChanged||unpublishedClaim&&controller.signal.aborted){
          if(unpublishedClaim){
            try{await gateway.retireUnpublishedClaim(gatewayOriginAtDispatch,task.body,value);}
            catch{gateway.recordBootstrapFailure('GATEWAY_CLAIM','LEASE_RELEASE_UNCONFIRMED');}
          }
          throw new TransportError('STORAGE_EFFECT_UNKNOWN','The Gateway action lost its verified editor or pairing.');
        }
        return {ok:true,requestId,value,configuration:gateway.configuration(),retryDelay:gateway.connectivityRetryDelayMs(),
          ...(task.action==='initialize'?{preservedFailures:gateway.diagnostics().preservedFailures}:{})};
      }catch(error){
        return {ok:false,requestId,error:safeFailure(error),retryDelay:gateway.connectivityRetryDelayMs()};
      }finally{
        if(exclusive)pairingBusy=false;
        active.delete(key);
      }
    })();
  });
}

export class BackgroundGatewayClient implements GatewaySessionTransport {
  private config:Configuration={origin:'',paired:false};
  private diagnosticState:Diagnostics={schemaVersion:1,events:[],preservedFailures:[]};
  private retryUntil=0;
  constructor(private readonly runtime:ExtensionRuntime){}
  configuration():Configuration{return {...this.config};}
  diagnostics():Diagnostics{return structuredClone(this.diagnosticState);}
  connectivityRetryDelayMs():number{return Math.max(0,Math.ceil(this.retryUntil-performance.now()));}
  private observe(action:Command,start:number,elapsedStart:number,failure?:TransportError):void{
    const route=action.action==='management'||action.action==='tab'
      ?{route:transportDiagnosticRoute(action.path),method:action.action==='management'?action.method:'POST'}
      :diagnosticActions[action.action];
    if(!route)return;
    const event={...route,at:start,elapsedMs:Math.max(0,Math.round(performance.now()-elapsedStart)),status:failure?.status??200,
      code:failure?.code??(action.action==='bootstrap-failure'?action.stage+':'+action.code:'OK'),
      ...(failure?.traceId?{traceId:failure.traceId}:{})};
    this.diagnosticState.events.push(event);
    if(this.diagnosticState.events.length>100)this.diagnosticState.events.shift();
    if(event.code!=='OK'){
      this.diagnosticState.preservedFailures.push(event);
      this.diagnosticState.preservedFailures=this.diagnosticState.preservedFailures.slice(-256);
    }
  }
  private async invoke(action:Command,options?:NetworkOptions):Promise<unknown>{
    const started=Date.now();
    const elapsedStart=performance.now();
    const signal=options?.signal;
    if(signal?.aborted)throw new TransportError('CANCELLED','The Gateway action was cancelled.');
    const requestId=crypto.randomUUID();
    const expectedInstance=this.config.pairingInstanceId;
    const cancel=()=>{void this.runtime.sendMessage({type:CHANNEL,requestId,cancel:true}).catch(()=>undefined);};
    // A nonpersistent background may disappear while an established session
    // awaits its poll or heartbeat. Resume only those exact lease-scoped
    // connectivity requests; the Gateway owns dispatch identity, and a lost
    // poll response never authorizes replay of an admitted effect.
    const interrupted=()=>{
      if(signal?.aborted)return new TransportError('CANCELLED','The Gateway action was cancelled.');
      const connectivity=action.action==='tab'&&typeof action.lease==='string'&&
        (action.path==='/api/v1/tab/poll'||action.path==='/api/v1/tab/heartbeat')&&
        this.config.paired&&expectedInstance!==undefined&&this.config.pairingInstanceId===expectedInstance;
      return connectivity
        ?new TransportError('GATEWAY_UNAVAILABLE','The original lease connectivity acknowledgement was interrupted.',0,undefined,undefined,true)
        :new TransportError('STORAGE_EFFECT_UNKNOWN','Gateway action acknowledgement was interrupted.');
    };
    signal?.addEventListener('abort',cancel,{once:true});
    try{
      const pending=this.runtime.sendMessage({type:CHANNEL,requestId,expectedInstance,command:action});
      if(signal?.aborted)cancel();
      const result=await pending as {ok?:unknown;requestId?:unknown;value?:unknown;configuration?:Configuration;
        error?:ReturnType<typeof safeFailure>;retryDelay?:number;preservedFailures?:Diagnostics['preservedFailures']}|undefined;
      if(result===undefined||result===null)throw interrupted();
      if(result.requestId!==requestId||typeof result.ok!=='boolean')
        throw new TransportError('STORAGE_EFFECT_UNKNOWN','Gateway acknowledgement is invalid.');
      if(Number.isFinite(result.retryDelay))this.retryUntil=performance.now()+result.retryDelay!;
      if(!result.ok)throw new TransportError(result.error?.code??'GATEWAY_UNAVAILABLE',
        result.error?.message??'Gateway action was denied or unconfirmed.',result.error?.status,result.error?.traceId,
        result.error?.retryAfter,result.error?.connectivityRetryable);
      if(result.configuration&&(this.config.pairingInstanceId===expectedInstance||action.action==='initialize'))
        this.config=result.configuration;
      if(result.preservedFailures)this.diagnosticState.preservedFailures=result.preservedFailures;
      this.observe(action,started,elapsedStart);
      return result.value;
    }catch(error){
      const failure=error instanceof TransportError?error:
        interrupted();
      this.observe(action,started,elapsedStart,failure);
      throw failure;
    }finally{signal?.removeEventListener('abort',cancel);}
  }
  async initialize():Promise<void>{await this.invoke({action:'initialize'});}
  async installationId():Promise<string>{
    const installation=await this.invoke({action:'installation'});
    if(!identity.safeParse(installation).success)throw new BrowserError('ACTIVATION_IDENTITY_MISMATCH','Browser identity requires authenticated recovery.');
    return installation as string;
  }
  async requireXpiWriterFence():Promise<void>{await this.invoke({action:'writer-fence'});}
  health(origin?:string):Promise<unknown>{return this.invoke({action:'health',origin});}
  async pair(origin:string,secret:string):Promise<void>{await this.invoke({action:'pair',origin,secret});}
  async recover(origin:string,secret:string):Promise<void>{await this.invoke({action:'recover',origin,secret});}
  async request(method:string,path:string,body?:unknown,options?:NetworkOptions):Promise<unknown>{
    const parsed=managementMethod.safeParse(method);
    if(!parsed.success)throw new TransportError('PATH_DENIED','The Gateway method is unavailable.');
    return this.invoke({action:'management',method:parsed.data,path,body,options:wireOptions(options)},options);
  }
  tab(path:string,body:unknown,lease?:string,options?:NetworkOptions):Promise<unknown>{
    return this.invoke({action:'tab',path,body,lease,options:wireOptions(options)},options);
  }
  notifications(lease:Parameters<GatewayTransport['notifications']>[0]){return gatewayNotifications(this,lease);}
  async exportResources():Promise<Uint8Array>{
    const result=await this.invoke({action:'export'});
    if(!(result instanceof Uint8Array))throw new TransportError('INVALID_RESPONSE','Gateway archive bytes are unavailable.');
    return result;
  }
  async importSettingsOrigin(origin:string):Promise<void>{await this.invoke({action:'suggest-origin',origin});}
  async disconnect():Promise<void>{await this.invoke({action:'disconnect'});}
  recordBootstrapFailure(stage:string,code:string):void {void this.invoke({action:'bootstrap-failure',stage,code}).catch(()=>undefined);}
}

function wireOptions(options:NetworkOptions|undefined):z.input<typeof actionOptions>|undefined{
  if(!options)return undefined;
  const {timeoutMs,idempotencyKey,keepalive}=options;
  return {timeoutMs,idempotencyKey,keepalive};
}
