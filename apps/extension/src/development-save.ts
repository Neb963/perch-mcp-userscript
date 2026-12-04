import { BrowserError, digest, equalIdentity, type NativeSnapshot } from './native-types.js';
import { NativeEffectNotInvoked } from './adapter.js';
import type { DevelopmentContext } from './development-v2.js';
import type { ActiveSegmentPermit } from './segment-invocation.js';
import { SavedSourceReader } from './lifecycle.js';
import {diagnosticReasonCode} from '../../../packages/contracts/src/operation-diagnostics.js';

type Reader = () => Promise<NativeSnapshot>;
async function contextReader(context: DevelopmentContext): Promise<Reader> {
  const identity = await context.vfs.adapter.assertIdentity();
  const reader = new SavedSourceReader();
  return () => reader.read(identity.slug,identity);
}
export async function developmentInfo(args: Record<string,unknown>, context: DevelopmentContext, read?: Reader) {
  await context.assertCurrent();
  const adapter = context.vfs.adapter;
  const identity = await adapter.assertIdentity();
  const [owned,canSave] = await Promise.all([adapter.ownership(),adapter.canSave()]);
  const verifiedSource = args.verifySource === true ? await adapter.snapshot() : null;
  const saved = args.verifySaved === true ? await (read ?? await contextReader(context))() : null;
  await context.assertCurrent();
  if (saved && !equalIdentity(saved.identity,identity))
    throw new BrowserError('BINDING_MISMATCH','Saved identity differs from the bound native editor.');
  const local=verifiedSource ? (await context.vfs.localView()).revision : null;
  return {identity,ownership:{known:owned!==null,owned},access:{known:canSave!==null,canSave},
    sourceRevision:{value:verifiedSource?.revision??null,verified:!!verifiedSource,
      ...(!verifiedSource?{reason:'NOT_VERIFIED'}:{})},
    localRevision:local?{value:local.value,verified:local.verified}:
      {value:null,verified:false,reason:'SOURCE_NOT_VERIFIED'},
    savedRevision:{value:saved?.revision??null,verified:!!saved,
      ...(!saved?{reason:'NOT_REQUESTED'}:{})},
    previewRevision:{value:null,verified:false,reason:'USE_PREVIEW_DIAGNOSTICS'},
    dirty:verifiedSource?.dirty??null,dirtyReason:verifiedSource?'VERIFIED_SOURCE':'SOURCE_NOT_VERIFIED',
    savedStatus:saved?{known:true,verified:true}: {known:false,verified:false,reason:'NOT_REQUESTED'}};
}
export async function saveDevelopment(args: Record<string,unknown>, context: DevelopmentContext, read?: Reader) {
  const adapter = context.vfs.adapter;
  if (!context.envelope.permissions.includes('SAVE')) throw new BrowserError('SCOPE_DENIED','Save requires explicit permission.');
  if (!adapter.options.externalWritesVerified)
    throw new BrowserError('UNSUPPORTED_INTERFACE','Native Save remains disabled pending operator acceptance.');
  await context.assertCurrent();
  const intended = await adapter.snapshot();
  if (intended.revision !== args.intendedSourceRevision)
    throw new BrowserError('STALE_REVISION','Draft differs from the intended SourceRevision.');
  const readSavedSnapshot = read ?? await contextReader(context);
  const previousSavedSnapshot = await readSavedSnapshot();
  await context.assertCurrent();
  if (!equalIdentity(previousSavedSnapshot.identity,intended.identity))
    throw new BrowserError('BINDING_MISMATCH','Saved source belongs to a different Generator or Draft.');
  if (previousSavedSnapshot.revision !== args.expectedSavedRevision)
    throw new BrowserError('STALE_REVISION','Verified saved base differs from expectedSavedRevision.');
  const holds = await context.vfs.unresolved();
  if (holds.some(entry=>entry.kind==='SAVE' || entry.paths.some(path=>path==='main.pjs'||path==='index.html'||path.startsWith('src/'))))
    throw new BrowserError('EFFECT_UNKNOWN','Reconcile the previous native effect before Save.');
  const operationId = context.envelope.operationId;
  const row = await context.vfs.prepareSaveCheckpoint({id:operationId,gatewayOperationId:operationId,
    state:'INTENT',kind:'SAVE',paths:Object.keys(intended.files),baseRevision:intended.revision,
    createdAt:Date.now(),identity:intended.identity,plannedHash:intended.revision});
  let dispatched = false,verified=false;
  let permit:ActiveSegmentPermit|void;
  try {
    const result = await adapter.save(intended.revision,{
      operationId,permission:true,previousSavedSnapshot,readSavedSnapshot,assertCurrent:context.assertCurrent,
      onDispatch: async () => {
        const inputDigest = await digest(JSON.stringify([context.envelope.target,intended.revision,previousSavedSnapshot.revision]));
        permit=await context.permit('save',inputDigest);
        await context.assertCurrent();
        permit?.assertCurrent('save');
        await context.vfs.persistSaveJournal({...row,state:'DISPATCHED'});
        dispatched = true;
      },
      beforeInvoke:()=>{
        permit?.consume('save');
        context.observePublication?.({state:'INVOKED_UNSETTLED',committed:[],uncertain:row.paths});
      },
    });
    if(result.status==='SUCCEEDED'&&result.committed.length){
      verified=true;
      context.observePublication?.({state:'COMMITTED_VERIFIED',committed:result.committed,uncertain:[],revision:result.revision});
    }
    await context.vfs.persistSaveJournal({...row,state:result.status,
      ...(verified?{committed:result.committed,inspectedRevision:result.revision,verifiedNativeRevision:result.revision,
        resolvedByReadback:true,resolutionMode:'VERIFIED_INTENDED_BYTES',resolvedAt:Date.now()}:{}),
    });
    if (result.status === 'SUCCEEDED') await context.vfs.settleCheckpointRetention().catch(() => undefined);
    return {...result,sourceRevision:{value:intended.revision,verified:true},
      savedRevision:{value:result.status==='SUCCEEDED'?result.revision:null,verified:result.status==='SUCCEEDED'}};
  } catch (error) {
    if(verified)throw new BrowserError('PARTIAL_EFFECT','The independently verified native Save receipt could not be persisted.');
    const noNativeEffect = error instanceof NativeEffectNotInvoked || !dispatched;
    const cause=diagnosticReasonCode(!noNativeEffect&&error instanceof BrowserError?error.code:undefined);
    const persisted = await context.vfs.persistSaveJournal({...row,state:noNativeEffect?'REJECTED':'UNKNOWN',
      ...(cause?{causeCode:cause}:{})})
      .then(() => true, () => false);
    if (noNativeEffect && persisted) {
      await context.vfs.settleCheckpointRetention().catch(() => undefined);
      throw error instanceof NativeEffectNotInvoked ? error.cause : error;
    }
    throw new BrowserError('EFFECT_UNKNOWN','Native Save requires an independent saved-source observation.',
      'Inspect the original Save checkpoint and provider state before considering a new Save.',cause??undefined);
  }
}
