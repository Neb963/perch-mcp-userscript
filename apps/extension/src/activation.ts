import { BrowserError, type KeyValueStore } from "./native-types.js";
import {isCanonicalUuid,isRetainedUuidText} from '../../../packages/contracts/src/uuid.js';

/** Extension-owned operator gate. Only the privileged background/manager may
 * mutate this record. Never expose these keys through the content store RPC.
 */
export const ACTIVATION_KEY = "perch:extension:activation";
export const INSTALLATION_KEY = "perch:installation-id";
interface ActivationRecord {
  kind:"perch-extension-activation-v1";
  revision:number;
  enabled:boolean;
  installationId:string;
  intentId:string;
  ownerAcknowledged:boolean;
  updatedAt:number;
}
export interface ActivationView {
  revision:number;
  enabled:boolean;
  hasInstallationId:boolean;
  mode:"UNINITIALIZED"|"INACTIVE"|"ACTIVE"|"MIGRATION_REQUIRED";
}
export interface ActivationAcknowledgment {
  legacyUserscriptStopped:true;
  existingEffectsReconciled:true;
  freshPairingAccepted:true;
}
function invalid(message:string,code="ACTIVATION_DENIED"):never{
  throw new BrowserError(code,message,
    "Do not enable the extension until any prior writer is stopped and held operations are reconciled.");
}
function readRecord(raw:unknown):ActivationRecord|undefined {
  if(raw===undefined)return undefined;
  if(!raw||typeof raw!=="object"||Array.isArray(raw))invalid("Malformed operator activation record.","STORAGE_CORRUPT");
  const r=raw as Record<string,unknown>;
  if(Object.keys(r).sort().join(",")!==
      ["kind","revision","enabled","installationId","intentId","ownerAcknowledged","updatedAt"].sort().join(",") ||
     r.kind!=="perch-extension-activation-v1" ||
     !Number.isSafeInteger(r.revision) || (r.revision as number)<1 ||
     typeof r.enabled!=="boolean" ||
     !isRetainedUuidText(r.installationId) || !isRetainedUuidText(r.intentId) ||
     r.ownerAcknowledged!==true||
     !Number.isSafeInteger(r.updatedAt) || (r.updatedAt as number)<1)
    invalid("Operator activation record is corrupt; no identity reset was performed.","STORAGE_CORRUPT");
  return r as unknown as ActivationRecord;
}
function ackValid(value:unknown):value is ActivationAcknowledgment {
  if(!value||typeof value!=="object"||Array.isArray(value))return false;
  const v=value as Record<string,unknown>;
  return Object.keys(v).length===3 &&
    v.legacyUserscriptStopped===true &&
    v.existingEffectsReconciled===true &&
    v.freshPairingAccepted===true;
}
export class ExtensionActivation {
  private queue:Promise<unknown>=Promise.resolve();
  private transitioning=false;
  constructor(private readonly store:KeyValueStore,
    private readonly invalidateStorage:()=>void=()=>undefined) {}
  async status():Promise<ActivationView>{
    const state=readRecord(await this.store.get(ACTIVATION_KEY));
    const identity=await this.store.get<unknown>(INSTALLATION_KEY);
    if(identity!==undefined&&!isRetainedUuidText(identity))
      invalid("Extension installation identity is corrupt.","STORAGE_CORRUPT");
    if(state && identity!==state.installationId)
      invalid("Extension installation identity changed or was lost; no replacement was generated.",
        "ACTIVATION_IDENTITY_MISMATCH");
    if((identity!==undefined&&!isCanonicalUuid(identity,4))||(state&&!isCanonicalUuid(state.intentId,4)))
      return {revision:state?.revision??0,enabled:false,hasInstallationId:typeof identity==='string',mode:'MIGRATION_REQUIRED'};
    return {
      revision:state?.revision??0,
      enabled:state?.enabled??false,
      hasInstallationId:typeof identity==="string",
      mode:!state?"UNINITIALIZED":state.enabled?"ACTIVE":"INACTIVE",
    };
  }
  async assertActive():Promise<string>{
    if(this.transitioning)invalid("Firefox extension activation change is settling.");
    const status=await this.status();
    if(status.mode==='MIGRATION_REQUIRED')
      invalid('The retained installation identity requires authenticated migration.','IDENTITY_MIGRATION_REQUIRED');
    if(!status.enabled)
      invalid("Firefox extension controller is not owner-activated.");
    const identity=await this.store.get<string>(INSTALLATION_KEY);
    if(this.transitioning)invalid("Firefox extension activation change is settling.");
    if(!isCanonicalUuid(identity,4))
      invalid("Owner-activated extension identity is absent.","ACTIVATION_IDENTITY_MISMATCH");
    return identity;
  }
  /** All state transitions serialize within the background event page. This
   * authority has no entrypoint from a page-world message or generator code.
   */
  transition(intent:"activate"|"deactivate",expectedRevision:number,
    intentId:string,ack?:unknown):Promise<ActivationView> {
    const perform=this.queue.then(()=>this.commit(intent,expectedRevision,intentId,ack));
    this.queue=perform.catch(()=>{});
    return perform;
  }
  /** Serialize the narrowly scoped offline recovery acknowledgement with
   * activation. A failed or stale inspection must not start a writer. */
  runWhileInactive<T>(expectedRevision:number,action:()=>Promise<T>):Promise<T>{
    const perform=this.queue.then(async()=>{
      const view=await this.status();
      if(view.enabled||view.revision!==expectedRevision||!view.hasInstallationId)
        invalid("Stop the extension and inspect the current recovery evidence again.","TAB_BUSY");
      return action();
    });
    this.queue=perform.catch(()=>{});
    return perform;
  }
  private async commit(intent:"activate"|"deactivate",
    expectedRevision:number,intentId:string,ack?:unknown):Promise<ActivationView>{
    if(!Number.isSafeInteger(expectedRevision)||expectedRevision<0||
       expectedRevision>1_000_000||!isCanonicalUuid(intentId,4))
      invalid("Invalid activation revision or idempotency key.","INVALID_INPUT");
    const before=readRecord(await this.store.get(ACTIVATION_KEY));
    if(before?.intentId===intentId) {
      if(before.enabled!==(intent==="activate"))
        invalid("Activation intent ID was reused for a different action.","NATIVE_CONFLICT");
      return this.status();
    }
    if((before?.revision??0)!==expectedRevision)
      invalid("Activation revision changed. Refresh the manager before retrying.","NATIVE_CONFLICT");
    if(intent==="activate"&&!ackValid(ack))
      invalid("Fresh-pairing and old-writer acknowledgements were not all accepted.");
    let installationId=await this.store.get<unknown>(INSTALLATION_KEY);
    if((installationId!==undefined&&!isCanonicalUuid(installationId,4))||
        (before&&!isCanonicalUuid(before.intentId,4)))
      invalid('The retained installation identity requires authenticated migration.','IDENTITY_MIGRATION_REQUIRED');
    if(before) {
      if(installationId!==before.installationId)
        invalid("Previous installation identity changed or disappeared.",
          "ACTIVATION_IDENTITY_MISMATCH");
    }else if(installationId===undefined && intent==="activate"){
      installationId=crypto.randomUUID();
      await this.publishVerified(INSTALLATION_KEY,installationId);
    }
    if(intent==="deactivate"&&!before)
      return this.status();
    if(!isCanonicalUuid(installationId,4))
      invalid("Installation identity is unavailable or malformed.",
        "ACTIVATION_IDENTITY_MISMATCH");
    const next:ActivationRecord={
      kind:"perch-extension-activation-v1",
      revision:(before?.revision??0)+1,
      enabled:intent==="activate",
      installationId,intentId,ownerAcknowledged:true,
      updatedAt:Date.now(),
    };
    this.transitioning=true;
    try {
      this.invalidateStorage();
      await this.publishVerified(ACTIVATION_KEY,next);
    } finally { this.transitioning=false; }
    return this.status();
  }
  private async publishVerified<T>(key:string,value:T):Promise<void>{
    try{await this.store.set(key,value);}
    catch{
      // A lost ack can be a successful effect. Read back the exact key;
      // never replay blindly under a new identity or intent.
      try {
        const observed=await this.store.get<unknown>(key);
        if(JSON.stringify(observed)===JSON.stringify(value))return;
      }catch{ /* Unknown effect remains denied. */ }
      invalid("Activation storage effect could not be reconciled.",
        "ACTIVATION_EFFECT_UNKNOWN");
    }
    const observed=await this.store.get<unknown>(key);
    if(JSON.stringify(observed)!==JSON.stringify(value))
      invalid("Activation write readback differs from requested state.",
        "ACTIVATION_EFFECT_UNKNOWN");
  }
}
