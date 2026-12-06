import assert from "node:assert/strict";
import {createHash} from 'node:crypto';
import test from "node:test";
import {
  BrowserController,
  type AdditionalTools,
} from "../../apps/extension/src/controller.js";
import { RuntimeTools } from "../../apps/extension/src/runtime-tools.js";
import { executeDevelopment } from '../../apps/extension/src/development-v2.js';
import { ExecutionError } from "../../apps/extension/src/compute.js";
import { NativeAdapter } from "../../apps/extension/src/adapter.js";
import { GatewayTransport,TransportError } from "../../apps/extension/src/transport.js";
import { MemoryStore } from "../../apps/extension/src/storage.js";
import {
  BrowserError,
  type FileWrite,
  type KeyValueStore,
  type NativeIdentity,
} from "../../apps/extension/src/native-types.js";
import { VirtualFileSystem } from "../../apps/extension/src/vfs.js";
import type {RestoreIntent} from '../../apps/extension/src/operator-backup.js';
import type { Permission } from "../../packages/contracts/src/index.js";
import {canonicalOperationJson} from '../../packages/contracts/src/canonical-operation.js';
import {stagedPublicationPayload,type SegmentAction,type SegmentRequest} from '../../packages/contracts/src/operations-v2.js';

type Lease = {
  contractVersion: 2;
  connectorId: string;
  assignmentGeneration: number;
  bindingGeneration: number;
  workspaceId: string;
  epoch: number;
  bindingRevision: number;
  tabInstanceId: string;
  leaseCredential: string;
  expiresAt: number;
  permissions: string[];
  segmentActionVersion?:2;
  installationId?:string;
};
type Internals = {
  lease: Lease;
  identity: NativeIdentity;
  stopped: boolean;
  vfs: VirtualFileSystem;
  execute(raw: unknown, lease: Lease): Promise<void>;
  renew(lease:Lease,controlOnly?:boolean):Promise<void>;
  applyFencedRestore(lease:Lease,vfs:VirtualFileSystem,writes:readonly FileWrite[],intent:RestoreIntent):Promise<void>;
};
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
function harness(
  options: {
    store?: KeyValueStore;
    callDevelopment?: AdditionalTools["callDevelopment"];
    failAck?: boolean;
    cancelInRunningAck?:number;
    dropTerminalAck?:boolean;
    heartbeatError?:TransportError;
    operatorHeartbeat?:true;
    receiptAcknowledgement?:'exact'|'mismatched';
    request?:GatewayTransport["request"];
    permissions?: string[];
    segmentReply?:(request:{operationId:string;segment:SegmentRequest;action?:SegmentAction})=>Record<string,unknown>;
  } = {},
) {
  const store = options.store ?? new MemoryStore();
  let identity: NativeIdentity = {
    generatorId: "native-id",
    slug: "fixture",
    draftId: "",
  };
  const adapter = {
    identity: async () => identity,
    assertIdentity: async () => identity,
    probe: async () => ({ ready: true, identity, dirty: true }),
    bind: () => {},
  } as unknown as NativeAdapter;
  const replies: Record<string, unknown>[] = [];
  const tabCalls: { path: string; body: Record<string, unknown> }[] = [];
  let uploadedLen = 0,droppedTerminalAck=false;
  const transport = {
    configuration: () => ({
      paired: true,
      origin: "https://fixture.workers.dev",
    }),
    installationId: async () => "installation",
    request:options.request,
    tab: async (path: string, body: Record<string, unknown>) => {
      if (options.failAck && body.phase === "RUNNING")
        throw new Error("ACK transport lost");
      tabCalls.push({ path, body });
      if(path==='/api/v1/tab/heartbeat'&&options.heartbeatError)throw options.heartbeatError;
      if(path==='/api/v1/tab/heartbeat'&&options.operatorHeartbeat)
        return {expiresAt:Date.now()+60_000,permissions:['READ_SOURCE','WRITE_SOURCE']};
      if (path === "/api/v1/tab/image") {
        if (body.action === "start") uploadedLen = 0;
        if (body.action === "chunk") uploadedLen += Buffer.from(String(body.data), "base64").length;
        return {
          operationId: body.operationId,
          index: body.index,
          nextOffset: uploadedLen,
          committed: body.action === "commit",
        };
      }
      if (path === "/api/v1/tab/segment") {
        if(options.segmentReply)return options.segmentReply(body as Parameters<NonNullable<typeof options.segmentReply>>[0]);
        const segment = body.segment as { sequence: number; digest: string };
        const issuedAt = Date.now();
        return { operationId: body.operationId, sequence: segment.sequence, digest: segment.digest,
          issuedAt, expiresAt: issuedAt + 5000 };
      }
      replies.push(body);
      if(body.phase==='RUNNING'&&options.cancelInRunningAck!==undefined)
        return {ok:true,operationId:body.operationId,phase:'RUNNING',cancelRequested:true,deadlineMs:options.cancelInRunningAck};
      if(options.dropTerminalAck&&body.phase!=='RUNNING'&&!droppedTerminalAck){
        droppedTerminalAck=true;
        throw new Error('Synthetic terminal acknowledgement lost.');
      }
      const receiptDigest=options.receiptAcknowledgement&&body.result?
        'v2:'+(options.receiptAcknowledgement==='exact'?createHash('sha256').update(canonicalOperationJson(body.result)).digest('hex'):'0'.repeat(64)):
        undefined;
      return { ok: true, terminalAccepted: true, operationId: body.operationId, phase: body.phase,receiptDigest };
    },
  } as unknown as GatewayTransport;
  let effects = 0;
  const tools: AdditionalTools = {
    callDevelopment: async (context) => {
      effects++;
      return options.callDevelopment ? options.callDevelopment(context) : { value: 1 };
    },
  };
  const controller = new BrowserController(adapter, store, transport, tools);
  const lease: Lease = {
    contractVersion: 2,
    connectorId: "connector",
    assignmentGeneration: 1,
    bindingGeneration: 1,
    workspaceId: "workspace",
    installationId: "installation",
    epoch: 2,
    bindingRevision: 1,
    tabInstanceId: controller.tabInstanceId,
    leaseCredential: "secret",
    expiresAt: Date.now() + 180000,
    permissions: options.permissions ?? [
      "COMPUTE",
      "PREVIEW_EXECUTE",
      "WRITE_SOURCE",
      "READ_SOURCE",
    ],
  };
  const bindingHash = "a".repeat(64);
  const bindingPrefix = `perch:binding-v2:installation:workspace:1:1:${bindingHash}`;
  const epochPrefix = `${bindingPrefix}:epoch:2`;
  let retentionStops = 0;
  const vfs = {
    prefix: epochPrefix,
    workspaceId: lease.workspaceId,
    adapter,
    closeRetentionMaintenance: () => { retentionStops++; },
    scope: {
      epochPrefix,
      bindingPrefix,
      workspaceId: lease.workspaceId,
      installationId: lease.installationId,
      assignmentGeneration: lease.assignmentGeneration,
      bindingGeneration: lease.bindingGeneration,
      generatorId: identity.generatorId,
      draftId: identity.draftId,
      epoch: lease.epoch,
      readOnly: false,
      assertCurrent: async () => {
        const current = await adapter.identity();
        if (current.generatorId !== "native-id" || current.draftId !== "")
          throw new BrowserError("BINDING_MISMATCH", "Identity changed.");
      },
    },
  } as unknown as VirtualFileSystem;
  const internal = controller as unknown as Internals;
  Object.assign(internal, {
    lease,
    identity,
    stopped: false,
    vfs,
  });
  const envelope = (changes: Record<string, unknown> = {}) => ({
    version: 2 as const,
    target: "w2.workspace.1.1",
    operationKey: "k2.1700000000000.550e8400-e29b-41d4-a716-446655440000",
    connectorId: "connector",
    grantId: "grant",
    assignmentGeneration: 1,
    bindingGeneration: 1,
    policyRevision: 1,
    permissionRevision: 1,
    operationId: "operation",
    workspaceId: lease.workspaceId,
    epoch: lease.epoch,
    bindingRevision: lease.bindingRevision,
    tabInstanceId: controller.tabInstanceId,
    deadlineMs: Date.now() + 30000,
    tool: "execute_js",
    args: { js: "return 1", timeoutMs: 5000, access: {} },
    permissions: ["COMPUTE"],
    traceId: "trace",
    ...changes,
  });
  return {
    controller,
    internal,
    lease,
    store,
    replies,
    tabCalls,
    envelope,
    effects: () => effects,
    retentionStops: () => retentionStops,
    changeIdentity: (value: NativeIdentity) => {
      identity = value;
    },
  };
}

test("controller rejects retired non-v2 lease execution before storage or native effects", async () => {
  const h = harness();
  const v1Lease = { ...h.lease, contractVersion: undefined } as unknown as Lease;
  h.internal.lease = v1Lease;
  await assert.rejects(
    h.internal.execute({ version: 1, operationId: "op-v1", tool: "read", args: { path: "main.pjs" } }, v1Lease),
    (error: unknown) => error instanceof BrowserError && error.code === "UPGRADE_REQUIRED",
  );
  assert.equal(h.effects(), 0);
  assert.equal(h.replies.length, 0);
  assert.deepEqual(await h.store.list(), []);
});

test("controller persists intent before ACK/effect and replays only a retained result", async () => {
  const h = harness();
  const envelope = h.envelope();
  await h.internal.execute(envelope, h.lease);
  assert.equal(h.effects(), 1);
  assert.equal(h.replies[0]?.phase, "RUNNING");
  assert.equal(h.replies[1]?.phase, "SUCCEEDED");
  const operation = await h.store.get<Record<string, unknown>>(
    `perch:binding-v2:installation:workspace:1:1:${"a".repeat(64)}:epoch:2:operation:operation`,
  );
  assert.equal(operation?.status, "SUCCEEDED");
  await h.internal.execute(envelope, h.lease);
  assert.equal(h.effects(), 1);
  assert.equal(h.replies.at(-1)?.phase, "SUCCEEDED");
});

test("controller rejects changed arguments under an existing Operation ID", async () => {
  const h = harness();
  const envelope = h.envelope();
  await h.internal.execute(envelope, h.lease);
  const replies=h.replies.length;
  await h.internal.execute({ ...envelope, args: { js: "return 2", timeoutMs: 5000, access: {} } }, h.lease);
  assert.equal(h.effects(), 1);
  assert.equal(h.replies.length,replies);
  assert.equal(h.controller.diagnostics().operationTrace.events.at(-1)?.causeCode,'NATIVE_CONFLICT');
});

test("controller rejects permission-ceiling changes under an existing Operation ID", async () => {
  const h = harness();
  const envelope = h.envelope();
  await h.internal.execute(envelope, h.lease);
  const replies=h.replies.length;
  await h.internal.execute({ ...envelope, permissions: ["COMPUTE", "PREVIEW_EXECUTE"] },h.lease);
  assert.equal(h.effects(), 1);
  assert.equal(h.replies.length,replies);
  assert.equal(h.controller.diagnostics().operationTrace.events.at(-1)?.causeCode,'NATIVE_CONFLICT');
});

test("controller retains proven rejection after a RUNNING acknowledgement transport failure", async () => {
  const h = harness({ failAck: true });
  const envelope = h.envelope();
  await h.internal.execute(envelope, h.lease);
  assert.equal(h.effects(), 0);
  assert.equal(h.replies.at(-1)?.phase,"REJECTED");
  assert.equal((h.replies.at(-1)?.result as {effectState:string}).effectState,"NONE");
  const replies=h.replies.length;
  await h.internal.execute(envelope, h.lease);
  assert.equal(h.effects(), 0);
  assert.equal(h.replies.length,replies);
});

test('REM-R18 the original controller cancels before any tool when the RUNNING acknowledgement requests it',async()=>{
  const deadlineMs=Date.now()+60_000;
  const h=harness({cancelInRunningAck:deadlineMs});
  await h.internal.execute(h.envelope({deadlineMs}),h.lease);
  assert.equal(h.effects(),0);
  assert.deepEqual(h.replies.map(reply=>reply.phase),['RUNNING','CANCELLED']);
  assert.equal((h.replies.at(-1)?.result as {effectState:string}).effectState,'NONE');
  assert.equal(h.tabCalls.filter(call=>call.path==='/api/v1/tab/segment').length,0);
});

test('REM-R19 a stale resolved journal does not block a different exact acknowledgement',async()=>{
  const region='1:'+'a'.repeat(64),calls:string[]=[];
  const local=[
    {id:'stale-local',gatewayOperationId:'stale-op'},
    {id:'verified-local',gatewayOperationId:'verified-op'},
    {id:'pending-local',gatewayOperationId:'pending-op'},
  ];
  const acknowledged:unknown[]=[];
  const h=harness({request:async(method,path)=>{
    assert.equal(method,'GET');
    calls.push(path);
    const operationId=path.split('/').at(-1);
    return {workspaceId:'workspace',operationId,workspaceApplied:operationId!=='pending-op',
      resolution:{resolvedByOperator:true,evidence:'Owner inspected this result.',
        observedRevision:operationId==='stale-op'?'1:'+'b'.repeat(64):region,observedDigest:'a'.repeat(64)}};
  }});
  const controller=h.controller as unknown as {
    syncResolvedLocal(vfs:VirtualFileSystem,workspaceId:string,current:()=>boolean):Promise<void>;
  };
  const vfs={
    unresolved:async()=>local,
    snapshot:async()=>({revision:region}),
    acknowledgeReconciliation:async(...args:unknown[])=>{acknowledged.push(args.slice(0,4));},
  } as unknown as VirtualFileSystem;
  await assert.rejects(controller.syncResolvedLocal(vfs,h.lease.workspaceId,()=>true),{code:'STALE_REVISION'});
  assert.deepEqual(calls,local.map(row=>'/api/v1/admin/workspaces/workspace/resolutions/'+row.gatewayOperationId));
  assert.deepEqual(acknowledged,[['verified-local',region,'Owner inspected this result.',local[1]]]);
});

test("controller refuses effects if durable intent storage fails", async () => {
  class FailedStore extends MemoryStore {
    override async set<T>(): Promise<void> {
      throw new Error("Storage unavailable");
    }
  }
  const h = harness({ store: new FailedStore() });
  await h.internal.execute(h.envelope(), h.lease);
  assert.equal(h.effects(), 0);
  assert.deepEqual(h.replies.map(reply=>reply.phase),["REJECTED"]);
  assert.equal((h.replies[0]?.result as {effectState:string}).effectState,"NONE");
});

test("controller does not repeat an effect if terminal storage fails after execution", async () => {
  class FailedTerminalStore extends MemoryStore {
    override async set<T>(key: string, value: T): Promise<void> {
      if (
        value &&
        typeof value === "object" &&
        "status" in value &&
        value.status !== "RUNNING"
      )
        throw new Error("Terminal write failed");
      return super.set(key, value);
    }
  }
  const h = harness({ store: new FailedTerminalStore() });
  const envelope = h.envelope();
  await h.internal.execute(envelope, h.lease);
  assert.equal(h.effects(), 1);
  assert.deepEqual(h.replies.map(reply=>reply.phase),["RUNNING"]);
  await h.internal.execute(envelope, h.lease);
  assert.equal(h.effects(), 1);
  assert.equal(h.replies.at(-1)?.phase, "UNKNOWN");
});

test("controller rejects wrong binding, Epoch and document before ACK or native effects", async () => {
  for (const change of [
    { workspaceId: "other-workspace" },
    { epoch: 1 },
    { tabInstanceId: "other-tab" },
    { bindingRevision: 2 },
  ]) {
    const h = harness();
    await h.internal.execute(h.envelope(change), h.lease);
    assert.equal(h.effects(), 0);
    assert.equal(h.replies.length, 0);
    assert.equal(h.controller.diagnostics().operationTrace.events.at(-1)?.causeCode,'STALE_EPOCH');
  }
  const h = harness();
  h.changeIdentity({
    generatorId: "native-id",
    slug: "fixture",
    draftId: "different-draft",
  });
  await h.internal.execute(h.envelope(), h.lease);
  assert.equal(h.effects(), 0);
  assert.equal(h.replies.length, 0);
  assert.equal(h.controller.diagnostics().operationTrace.events.at(-1)?.causeCode,'BINDING_MISMATCH');
});

test('REM-R01 mismatched retained filesystem scope refuses the exact envelope before durable intent or effect',async()=>{
  for(const scopeChange of [
    {workspaceId:'foreign-workspace'}, {installationId:'foreign-installation'},
    {assignmentGeneration:2}, {bindingGeneration:2}, {epoch:1},
  ]){
    const h=harness();
    Object.assign(h.internal.vfs.scope!,scopeChange);
    await h.internal.execute(h.envelope(),h.lease);
    assert.equal(h.effects(),0);
    assert.deepEqual(h.replies,[]);
    assert.deepEqual(await h.store.list(),[]);
    assert.equal(h.controller.diagnostics().operationTrace.events.at(-1)?.causeCode,'STALE_EPOCH');
  }
});

test("controller denies envelope permissions exceeding the current lease before execution", async () => {
  const h = harness({ permissions: ["COMPUTE"] });
  await h.internal.execute(h.envelope({ permissions: ["COMPUTE", "PREVIEW_EXECUTE"] }), h.lease);
  assert.equal(h.effects(), 0);
  assert.equal(h.replies.length, 0);
  assert.equal(h.controller.diagnostics().operationTrace.events.at(-1)?.causeCode,'STALE_EPOCH');
});

test("controller denies concurrent execution and Workspace switch while an effect runs", async () => {
  const started = deferred<void>(),
    finish = deferred<void>();
  const h = harness({
    callDevelopment: async () => {
      started.resolve();
      await finish.promise;
      return { value: 1 };
    },
  });
  const running = h.internal.execute(h.envelope(), h.lease);
  await started.promise;
  await assert.rejects(
    h.internal.execute(
      h.envelope({ operationId: "second-operation" }),
      h.lease,
    ),
    (error: unknown) =>
      !!error &&
      typeof error === "object" &&
      "code" in error &&
      error.code === "TAB_BUSY",
  );
  await assert.rejects(
    h.controller.attach({ id: "other-workspace" }),
    (error: unknown) =>
      !!error &&
      typeof error === "object" &&
      "code" in error &&
      error.code === "TAB_BUSY",
  );
  finish.resolve();
  await running;
  assert.equal(h.effects(), 1);
});

test("controller pause aborts active scoped signal without asserting false cancellation after completion", async () => {
  const started = deferred<void>(),
    resume = deferred<void>();
  let signal!: AbortSignal;
  const h = harness({
    callDevelopment: async (context) => {
      signal = context.signal;
      started.resolve();
      await resume.promise;
      assert.equal(context.signal.aborted, true);
      return { value: 1 };
    },
  });
  const running = h.internal.execute(
    h.envelope({ permissions: ["COMPUTE", "PREVIEW_EXECUTE"] }),
    h.lease,
  );
  await started.promise;
  await h.controller.pause();
  assert.equal(signal.aborted, true);
  assert.equal(h.retentionStops(), 1);
  resume.resolve();
  await running;
  assert.equal(h.effects(), 1);
  assert.notEqual(h.replies.at(-1)?.phase, "CANCELLED");
});

test('REM-R01 Pause during original segment journal persistence cannot issue a new Gateway permit',async()=>{
  const entered=deferred<void>(),settle=deferred<void>();
  class DelayedJournal extends MemoryStore {
    override async set<T>(key:string,value:T):Promise<void>{
      if(key.includes(':operation:')&&value&&typeof value==='object'&&'status' in value&&value.status==='RUNNING'&&
        'segments' in value&&Array.isArray(value.segments)&&value.segments.length===1){
        await super.set(key,value);
        entered.resolve();
        await settle.promise;
        return;
      }
      await super.set(key,value);
    }
  }
  const store=new DelayedJournal();
  let invoked=false;
  const h=harness({store,callDevelopment:async context=>{
    const permit=await context.permit('save','a'.repeat(64));
    permit?.consume();
    invoked=true;
    return {status:'SUCCEEDED'};
  }});
  const envelope=h.envelope(),key=h.internal.vfs.prefix+':operation:'+envelope.operationId;
  const running=h.internal.execute(envelope,h.lease);
  await entered.promise;
  await h.controller.pause();
  settle.resolve();
  await running;
  assert.equal(invoked,false);
  assert.equal(h.tabCalls.filter(call=>call.path==='/api/v1/tab/segment').length,0);
  assert.equal(h.controller.diagnostics().connection,'paused');
  const row=await store.get<{status:string;result:{effectState:string}}>(key);
  assert.equal(row?.status,'CANCELLED');
  assert.equal(row?.result.effectState,'NONE');
});

test('REM-R01 late verified readback settles original receipt without changing stopped session diagnostics',async()=>{
  const entered=deferred<void>(),settle=deferred<void>();
  const h=harness({callDevelopment:async()=>{
    entered.resolve();
    await settle.promise;
    return {revision:'synthetic-verified'};
  }});
  const originalReadback=h.controller.diagnostics().sourceReadback;
  const running=h.internal.execute(h.envelope({tool:'generator_info',args:{verifySource:true},permissions:['READ_SOURCE']}),h.lease);
  await entered.promise;
  await h.controller.pause();
  settle.resolve();
  await running;
  assert.deepEqual(h.controller.diagnostics().sourceReadback,originalReadback);
  assert.equal(h.controller.diagnostics().connection,'paused');
  assert.equal(h.replies.at(-1)?.phase,'SUCCEEDED');
  assert.equal(h.effects(),1);
});

test("REM-R66 controller correlates issuance and native invocation without recording the action digest", async () => {
  const operationId = "11111111-1111-4111-8111-111111111111";
  const inputDigest = "b".repeat(64);
  const h = harness({callDevelopment: async context => {
    const permit = await context.permit("save", inputDigest);
    assert.ok(permit);
    permit.consume();
    return { status: "SUCCEEDED" };
  }});
  await h.internal.execute(h.envelope({ operationId }), h.lease);
  const events = h.controller.diagnostics().operationTrace.events.filter(event => event.stage.startsWith("SEGMENT_"));
  assert.deepEqual(events.map(({stage,segmentSequence,receiptId})=>[stage,segmentSequence,receiptId]), [
    ["SEGMENT_ISSUED",0,null],["SEGMENT_INVOKED",0,null],
  ]);
  assert.ok(events.every(event => event.operationId === operationId));
  assert.ok(!JSON.stringify(events).includes(inputDigest));
  assert.equal(h.replies.at(-1)?.phase, "SUCCEEDED");
});

test('REM-R66 session loss reports the original Operation and its fixed retirement cause',async t=>{
  for(const cause of ['LOCAL_STOPPED','DOCUMENT_UNLOADED','BINDING_MISMATCH','REVOKED'])await t.test(cause,async()=>{
    const entered=deferred<void>(),settle=deferred<void>(),operationId=crypto.randomUUID(),traceId=crypto.randomUUID();
    const privateText='synthetic-revocation-secret';
    const h=harness({heartbeatError:new TransportError('REVOKED',privateText),callDevelopment:async context=>{
      entered.resolve();
      await settle.promise;
      assert.equal(context.signal.aborted,true);
      return {fixture:true};
    }});
    const running=h.internal.execute(h.envelope({operationId,traceId}),h.lease);
    try{
      await entered.promise;
      if(cause==='LOCAL_STOPPED'||cause==='DOCUMENT_UNLOADED')await h.controller.pause(cause==='DOCUMENT_UNLOADED');
      else if(cause==='BINDING_MISMATCH'){
        h.changeIdentity({generatorId:'different',slug:'different',draftId:''});
        await h.internal.renew(h.lease);
      }else await h.internal.renew(h.lease,true);
      const trace=h.controller.diagnostics().operationTrace;
      const losses=trace.events.filter(row=>row.stage==='SESSION_LOST');
      assert.equal(losses.length,1);
      assert.equal(losses[0]?.operationId,operationId);
      assert.equal(losses[0]?.traceId,traceId);
      assert.equal(losses[0]?.causeCode,cause);
      assert.equal(losses[0]?.sessionGeneration,h.lease.epoch);
      assert.equal(losses[0]?.retry,'AFTER_RECONCILIATION');
      assert.ok(typeof losses[0]?.durationMs==='number'&&losses[0].durationMs>=0);
      assert.doesNotMatch(JSON.stringify(trace),new RegExp(privateText));
    }finally{settle.resolve();await running;}
  });
});

test('REM-R66 terminal acknowledgement events carry only the verified canonical receipt digest',async()=>{
  for(const receiptAcknowledgement of ['exact','mismatched'] as const){
    const h=harness({receiptAcknowledgement});
    const operationId=crypto.randomUUID();
    await h.internal.execute(h.envelope({operationId}),h.lease);
    const result=h.replies.at(-1)?.result;
    assert.ok(result);
    const expected='v2:'+createHash('sha256').update(canonicalOperationJson(result)).digest('hex');
    const ack=h.controller.diagnostics().operationTrace.events.filter(row=>['ACK_RECEIVED','ACK_PERSISTED'].includes(row.stage));
    assert.deepEqual(ack.map(row=>[row.stage,row.operationId,row.receiptId]),receiptAcknowledgement==='exact'?
      [['ACK_RECEIVED',operationId,expected],['ACK_PERSISTED',operationId,expected]]:[]);
    assert.equal((result as {status:string}).status,'SUCCEEDED');
  }
});

test('REM-R08 the Controller anchors the original window before hashing the staged publication seal',async t=>{
  for(const delay of [499,500,501])await t.test(`${delay} ms`,async sub=>{
    let wall=Date.now(),elapsed=100,sealed='',sawSeal=false,invocations=0;
    sub.mock.method(Date,'now',()=>wall);
    sub.mock.method(performance,'now',()=>elapsed);
    const hash=crypto.subtle.digest.bind(crypto.subtle);
    sub.mock.method(crypto.subtle,'digest',async (algorithm:AlgorithmIdentifier,input:BufferSource)=>{
      if(sealed&&ArrayBuffer.isView(input)&&new TextDecoder().decode(input)===sealed){
        assert.equal(sawSeal,false);
        sawSeal=true;
        elapsed+=delay;
        wall-=10_000;
      }
      return hash(algorithm,input);
    });
    const target='w2.workspace.1.1',planDigest='v2:'+'a'.repeat(64),operationId=crypto.randomUUID();
    const h=harness({segmentReply(request){
      assert.equal(request.operationId,operationId);
      assert.ok(request.action);
      sealed=canonicalOperationJson(stagedPublicationPayload({planDigest,target,operationId},request.segment,request.action));
      return {operationId,sequence:request.segment.sequence,digest:request.segment.digest,kind:'source-publication',
        target,workspaceId:'workspace',connectorId:'connector',grantId:'grant',bindingRevision:1,epoch:2,actionIndex:0,
        issuedAt:wall,expiresAt:wall+500,planDigest,stageSeal:'v2:'+createHash('sha256').update(sealed).digest('hex')};
    },callDevelopment:async context=>{
      const permit=await context.permit('source-publication','b'.repeat(64),{publication:{writes:[['scratch/file','c'.repeat(64)]]}});
      assert.ok(permit);
      permit.consume('source-publication');
      invocations++;
      return {status:'SUCCEEDED'};
    }});
    h.lease.segmentActionVersion=2;
    await h.internal.execute(h.envelope({operationId}),h.lease);
    assert.equal(sawSeal,true);
    assert.equal(invocations,delay<500?1:0);
    const result=h.replies.at(-1)?.result as {status:string;effectState:string;error?:{code:string}};
    assert.equal(result.status,delay<500?'SUCCEEDED':'REJECTED');
    if(delay>=500){
      assert.equal(result.effectState,'NONE');
      assert.equal(result.error?.code,'TIMEOUT');
    }
    assert.equal(h.tabCalls.filter(call=>call.path==='/api/v1/tab/segment').length,1);
  });
});

test('REM-R08 a compatibility receipt without its original issuance cannot authorize an invocation',async()=>{
  let invoked=false;
  const h=harness({segmentReply:request=>({operationId:request.operationId,sequence:request.segment.sequence,
    digest:request.segment.digest,expiresAt:Date.now()+5000}),callDevelopment:async context=>{
    const permit=await context.permit('save','a'.repeat(64));
    permit?.consume('save');
    invoked=true;
    return {status:'SUCCEEDED'};
  }});
  await h.internal.execute(h.envelope(),h.lease);
  assert.equal(invoked,false);
  const result=h.replies.at(-1)?.result as {status:string;effectState:string;error:{code:string}};
  assert.equal(result.status,'REJECTED');
  assert.equal(result.effectState,'NONE');
  assert.equal(result.error.code,'SCOPE_DENIED');
});

test('REM-R08 recovery after possible invocation never acquires another segment',async t=>{
  for(const failure of ['terminal journal','terminal acknowledgement'] as const)await t.test(failure,async()=>{
    class DroppedTerminalStore extends MemoryStore {
      override async set<T>(key:string,value:T):Promise<void>{
        if(failure==='terminal journal'&&key.includes(':operation:')&&value&&typeof value==='object'&&
          'status' in value&&value.status==='UNKNOWN')throw new Error('Synthetic interruption before terminal write.');
        await super.set(key,value);
      }
    }
    const store=new DroppedTerminalStore();
    let invocations=0;
    const h=harness({store,dropTerminalAck:failure==='terminal acknowledgement',callDevelopment:async context=>{
      const permit=await context.permit('save','a'.repeat(64));
      assert.ok(permit);
      permit.consume('save');
      invocations++;
      throw new ExecutionError('EFFECT_UNKNOWN','Synthetic native reply lost after invocation.','UNKNOWN');
    }});
    const operationId=crypto.randomUUID(),envelope=h.envelope({operationId,tool:'save_generator'});
    await h.internal.execute(envelope,h.lease);
    const key=h.internal.vfs.prefix+':operation:'+operationId;
    const before=await store.get<{status:string;segments:SegmentRequest[];result?:unknown}>(key);
    assert.ok(before);
    assert.equal(before.status,failure==='terminal journal'?'RUNNING':'UNKNOWN');
    assert.deepEqual(before.segments,[{sequence:0,kind:'save',digest:'a'.repeat(64)}]);
    await h.internal.execute(envelope,h.lease);
    assert.equal(invocations,1);
    assert.equal(h.tabCalls.filter(call=>call.path==='/api/v1/tab/segment').length,1);
    assert.deepEqual(await store.get(key),before);
    const recovered=h.replies.at(-1)?.result as {operationId:string;status:string;effectState:string};
    assert.equal(recovered.operationId,operationId);
    assert.equal(recovered.status,'UNKNOWN');
    assert.equal(recovered.effectState,'POSSIBLE');
    if(before.result)assert.deepEqual(recovered,before.result);
  });
});

test("controller preserves explicit no-effect timeout without falsely assuming unknown mutation", async () => {
  const h = harness({
    callDevelopment: async () => {
      throw Object.assign(new BrowserError("TIMEOUT", "Isolated loop terminated"), {
        effectState: "NONE",
      });
    },
  });
  await h.internal.execute(h.envelope(), h.lease);
  const result = h.replies.at(-1)?.result as {
    status: string;
    effectState: string;
  };
  assert.equal(result.status, "REJECTED");
  assert.equal(result.effectState, "NONE");
});

test('REM-R12 the Controller preserves a verified private write through receipt and output faults',async()=>{
  for(const fault of ['receipt','format'] as const){
    class ObservedStore extends MemoryStore {
      rootWrites=0;
      override async set<T>(key:string,value:T):Promise<void>{
        if(fault==='receipt'&&key.includes(':journal:')&&value&&typeof value==='object'&&'state' in value&&value.state==='SUCCEEDED')
          throw new Error('Synthetic loss of the file journal write after readback.');
        if(key.endsWith(':root:local'))this.rootWrites++;
        await super.set(key,value);
      }
    }
    const store=new ObservedStore();
    const h=harness({store,callDevelopment:async context=>{
      const verified=await executeDevelopment(context);
      return fault==='format'?{...verified as object,toJSON(){throw new Error('Synthetic result formatting failure.');}}:verified;
    }});
    const vfs=await VirtualFileSystem.openBound(h.internal.vfs.adapter,store,{workspaceId:h.lease.workspaceId,
      installationId:'installation',assignmentGeneration:1,bindingGeneration:1,epoch:h.lease.epoch,
      generatorId:'native-id',draftId:''},{assertCurrent:()=>undefined});
    h.internal.vfs=vfs;
    const operationId=crypto.randomUUID(),path='scratch/effect.txt',content='verified fixture bytes';
    await h.internal.execute(h.envelope({operationId,tool:'write',permissions:['READ_SOURCE','WRITE_SOURCE'],
      args:{files:[{path,encoding:'utf8',content,ifAbsent:true}]}}),h.lease);
    const result=h.replies.at(-1)?.result as {status:string;effectState:string;error?:{code:string}};
    assert.equal(result.status,'PARTIAL');
    assert.equal(result.effectState,'PARTIAL');
    assert.equal(result.error?.code,'PARTIAL_EFFECT');
    assert.equal(store.rootWrites,1);
    const view=await vfs.localView();
    assert.equal(new TextDecoder().decode(await view.read(path)),content);
    const [journalKey]=await store.list().then(keys=>keys.filter(key=>key.startsWith(`${vfs.prefix}:journal:`)));
    assert.ok(journalKey);
    const publication=await store.get<{state:string;plannedLocalRevision:string;gatewayOperationId:string}>(journalKey);
    assert.equal(publication?.gatewayOperationId,operationId);
    assert.equal(publication?.plannedLocalRevision,view.revision.value);
    assert.equal(publication?.state,fault==='receipt'?'INTENT':'SUCCEEDED');
    const retained=await store.get<{status:string;segments:unknown[]}>(`${vfs.prefix}:operation:${operationId}`);
    assert.equal(retained?.status,'PARTIAL');
    assert.equal(retained?.segments.length,1);
    assert.equal(h.tabCalls.filter(call=>call.path==='/api/v1/tab/segment').length,1);
  }
});

test('REM-R14 terminal projection preserves verified group evidence over a no-effect report',async()=>{
  const operationId=crypto.randomUUID();
  const h=harness({callDevelopment:async context=>{
    await context.recordStep({index:0,stepId:operationId+':0',tool:'write',status:'STAGED',effectState:'NONE',
      paths:[{path:'scratch/fixture',outcome:'STAGED'}]});
    const permit=await context.permit('source-publication','a'.repeat(64));
    assert.ok(permit);
    permit.consume('source-publication');
    await context.recordBatchPublication?.({firstStep:0,stepCount:1,state:'COMMITTED_VERIFIED',committed:[0],uncertain:[]});
    return {status:'SUCCEEDED',effectState:'NONE'};
  }});
  await h.internal.execute(h.envelope({operationId,tool:'batch'}),h.lease);
  const result=h.replies.at(-1)?.result as {operationId:string;status:string;effectState:string};
  assert.equal(result.operationId,operationId);
  assert.equal(result.status,'SUCCEEDED');
  assert.equal(result.effectState,'VERIFIED');
  assert.equal(h.tabCalls.filter(call=>call.path==='/api/v1/tab/segment').length,1);
});

test('REM-R14 terminal receipt fits the original journal without dropping verified progress',async()=>{
  const operationId=crypto.randomUUID(),value='confidential-fixture-'.repeat(10_000);
  let formatting=0;
  const h=harness({callDevelopment:async context=>{
    for(let i=0;i<16;i++)await context.recordStep({index:i,stepId:`${operationId}:${i}`,tool:'write',status:'STAGED',
      effectState:'NONE',paths:Array.from({length:25},(_,j)=>({path:`scratch/${i}-${j}/`+'a'.repeat(420),outcome:'STAGED'}))});
    const permit=await context.permit('source-publication','a'.repeat(64));
    assert.ok(permit);
    permit.consume('source-publication');
    await context.recordBatchPublication?.({firstStep:0,stepCount:16,state:'COMMITTED_VERIFIED',committed:[0],uncertain:[]});
    return {toJSON(){formatting++;return {fixture:value};}};
  }});
  await h.internal.execute(h.envelope({operationId,tool:'batch'}),h.lease);
  const row=await h.store.get<{steps:unknown[];segments:unknown[];batchPublications:unknown[];result:unknown}>(
    h.internal.vfs.prefix+':operation:'+operationId);
  assert.ok(row);
  assert.equal(formatting,1);
  assert.equal(row.steps.length,16);
  assert.equal(row.segments.length,1);
  assert.equal(row.batchPublications.length,1);
  assert.deepEqual(row.result,{operationId,status:'SUCCEEDED',effectState:'VERIFIED',data:{resultAvailability:'TOO_LARGE'}});
  assert.equal(new TextEncoder().encode(JSON.stringify(row)).byteLength<384*1024,true);
  assert.deepEqual(h.replies.at(-1)?.result,row.result);
  assert.doesNotMatch(JSON.stringify(row),/confidential-fixture/);
});

test('REM-R13 operator restore preserves partial and uncertain effects with their fixed causes',async t=>{
  const cases=[
    {code:'STALE_REVISION',expected:'REJECTED',effect:'NONE',progress:undefined},
    {code:'PARTIAL_EFFECT',expected:'PARTIAL',effect:'PARTIAL',progress:undefined},
    {code:'STORAGE_EFFECT_UNKNOWN',expected:'UNKNOWN',effect:'POSSIBLE',progress:'INVOKED_UNSETTLED'},
    {code:'LIMIT_EXCEEDED',expected:'PARTIAL',effect:'PARTIAL',progress:'COMMITTED_VERIFIED'},
  ] as const;
  for(const {code,expected,effect,progress} of cases)await t.test(code,async()=>{
    const h=harness(),path='src/archive.txt';
    const vfs=h.internal.vfs;
    Object.assign(vfs.scope!,{assignmentGeneration:1,bindingGeneration:1});
    vfs.writeBatch=async(_writes,_revision,_operationId,assertCurrent,_authorize,observe)=>{
      await assertCurrent?.();
      if(progress)observe?.({state:progress,committed:progress==='COMMITTED_VERIFIED'?[path]:[],
        uncertain:progress==='INVOKED_UNSETTLED'?[path]:[],revision:'1:'+'b'.repeat(64)});
      throw new BrowserError(code,'Synthetic private provider body.');
    };
    const intent={mode:'source-only',archiveSha256:'c'.repeat(64),expectedRevision:'0:'+'a'.repeat(64)} as const;
    await assert.rejects(h.internal.applyFencedRestore(h.lease,vfs,[{path,bytes:new Uint8Array([1])}],intent),
      {code:expected==='REJECTED'?code:expected==='PARTIAL'?'PARTIAL_EFFECT':'EFFECT_UNKNOWN'});
    const outcome=h.replies.at(-1)?.result as {operationId:string;status:string;effectState:string;data:{causeCode:string}};
    assert.equal(outcome.status,expected);
    assert.equal(outcome.effectState,effect);
    assert.equal(outcome.data.causeCode,code);
    assert.equal(outcome.operationId,h.tabCalls.find(call=>call.body.action==='acquire')?.body.operationId);
    assert.doesNotMatch(JSON.stringify(outcome),/private provider body/);
  });
});

test('REM-R13 a staged private import reopens only after independently proven non-invocation',async t=>{
  for(const code of ['STALE_REVISION','PARTIAL_EFFECT','STORAGE_EFFECT_UNKNOWN'] as const)await t.test(code,async()=>{
    const h=harness({operatorHeartbeat:true});
    const vfs=await VirtualFileSystem.openBound(h.internal.vfs.adapter,h.store,{workspaceId:h.lease.workspaceId,
      installationId:'installation',assignmentGeneration:1,bindingGeneration:1,epoch:h.lease.epoch,
      generatorId:'native-id',draftId:''},{assertCurrent:()=>undefined});
    h.internal.vfs=vfs;
    h.lease.installationId='installation';
    let invocations=0;
    vfs.writeOperatorPrivateFile=async(_attempt,_bytes,assertCurrent,observe)=>{
      await assertCurrent?.();
      invocations++;
      if(code!=='STALE_REVISION')observe?.({state:code==='PARTIAL_EFFECT'?'COMMITTED_VERIFIED':'INVOKED_UNSETTLED',
        committed:code==='PARTIAL_EFFECT'?['scratch/fixture']:[],uncertain:code==='STORAGE_EFFECT_UNKNOWN'?['scratch/fixture']:[]});
      throw new BrowserError(code,'Synthetic private publication fault.');
    };
    const bytes=new Uint8Array([0,5,255]);
    const stage=await h.controller.stagePrivateFile('scratch/fixture',bytes);
    const {expectedLocalRevision}=await h.controller.previewPrivateFileImport(stage.id);
    await assert.rejects(h.controller.importPrivateFile(stage.id,expectedLocalRevision),{code});
    const [retained]=await h.controller.listPrivateFiles();
    assert.equal(retained?.id,stage.id);
    assert.equal(retained?.sha256,stage.sha256);
    assert.equal(retained?.state,code==='STALE_REVISION'?'OPEN':'COMMITTING');
    const stored=await h.store.get<{scope:Record<string,unknown>}>(`perch:operator-private-stage:installation:${stage.id}`);
    assert.deepEqual(Object.keys(stored!.scope).sort(),['assignmentGeneration','bindingGeneration','draftId','epoch',
      'generatorId','installationId','workspaceId']);
    if(code!=='STALE_REVISION')
      await assert.rejects(h.controller.importPrivateFile(stage.id,expectedLocalRevision),{code:'EFFECT_UNKNOWN'});
    assert.equal(invocations,1);
  });
});

test('REM-R13 private import recovery credits only the original verified publication journal',async t=>{
  for(const journal of ['legacy','different-stage','original'] as const)await t.test(journal,async()=>{
    const store=new MemoryStore();
    const h=harness({operatorHeartbeat:true,store});
    const vfs=await VirtualFileSystem.openBound(h.internal.vfs.adapter,store,{workspaceId:h.lease.workspaceId,
      installationId:'installation',assignmentGeneration:1,bindingGeneration:1,epoch:h.lease.epoch,
      generatorId:'native-id',draftId:''},{assertCurrent:()=>undefined});
    h.internal.vfs=vfs;
    h.lease.installationId='installation';
    const bytes=new Uint8Array([0,5,255]),path='scratch/private-import';
    const stage=await h.controller.stagePrivateFile(path,bytes);
    const key=`perch:operator-private-stage:installation:${stage.id}`;
    const {expectedLocalRevision}=await h.controller.previewPrivateFileImport(stage.id);
    const set=store.set.bind(store);
    let rootWrites=0,failFinish=true;
    store.set=async(keyToWrite,value)=>{
      if(keyToWrite===`${vfs.prefix}:root:local`)rootWrites++;
      if(keyToWrite===key&&(value as {state?:string})?.state==='IMPORTED'&&failFinish)
        throw new Error('Synthetic private terminal receipt storage failure.');
      return set(keyToWrite,value);
    };
    if(journal==='legacy'){
      const row=await store.get<Record<string,unknown>>(key);
      await store.set(key,{...row,expectedLocalRevision,state:'COMMITTING'});
      await vfs.writeLocalBatch([{path,bytes}],expectedLocalRevision);
    }else{
      await assert.rejects(h.controller.importPrivateFile(stage.id,expectedLocalRevision),{code:'PARTIAL_EFFECT'});
    }
    assert.equal(rootWrites,1);
    const originalRevision=(await vfs.localView()).revision.value;
    const privateStage=await store.get<{journalId?:string}>(key);
    const retainedKey=`${vfs.prefix}:journal:${privateStage?.journalId}`;
    const retained=await store.get<Record<string,unknown>>(retainedKey);
    if(journal==='different-stage')await store.set(retainedKey,{...retained,operatorStageId:crypto.randomUUID()});
    if(journal==='original'){
      await vfs.writeLocalBatch([{path:'scratch/later',bytes:new Uint8Array([9])}],originalRevision);
      assert.equal(rootWrites,2);
    }
    failFinish=false;
    await assert.rejects(h.controller.previewPrivateFileImport(stage.id),{code:'EFFECT_UNKNOWN'});
    await assert.rejects(h.controller.importPrivateFile(stage.id,expectedLocalRevision),{code:'EFFECT_UNKNOWN'});
    if(journal==='original'){
      assert.equal(retained?.operatorStageId,stage.id);
      assert.equal(retained?.plannedLocalRevision,originalRevision);
      assert.equal(retained?.resolvedByReadback,true);
      assert.deepEqual(await h.controller.reconcilePrivateFileImport(stage.id),{localRevision:originalRevision});
      assert.equal((await h.controller.listPrivateFiles())[0]?.state,'IMPORTED');
      assert.deepEqual(await store.get(retainedKey),retained);
      assert.equal(rootWrites,2);
    }else{
      await assert.rejects(h.controller.reconcilePrivateFileImport(stage.id),{code:'EFFECT_UNKNOWN'});
      assert.equal((await h.controller.listPrivateFiles())[0]?.state,'COMMITTING');
      assert.deepEqual(await store.get(key),privateStage);
      assert.equal(rootWrites,1);
    }
    assert.deepEqual(await (await vfs.localView()).read(path),bytes);
  });
});

test('REM-R13 the Controller keeps a fixed Save cause alongside the uncertain terminal receipt',async()=>{
  const h=harness({callDevelopment:async()=>{
    throw new BrowserError('EFFECT_UNKNOWN','Synthetic native failure body.','Inspect the saved source.','CHALLENGE_REQUIRED');
  }});
  await h.internal.execute(h.envelope({tool:'save_generator'}),h.lease);
  const result=h.replies.at(-1)?.result as {status:string;effectState:string;data:unknown};
  assert.equal(result.status,'UNKNOWN');
  assert.equal(result.effectState,'POSSIBLE');
  assert.deepEqual(result.data,{causeCode:'CHALLENGE_REQUIRED'});
  assert.doesNotMatch(JSON.stringify(result),/Synthetic native failure body/);
});

test("controller preserves partial and unknown effect states cleanly", async () => {
  for (const state of ["PARTIAL", "UNKNOWN"] as const) {
    const h = harness({
      callDevelopment: async () => {
        throw new ExecutionError("LIMIT_EXCEEDED", "Interrupted broker effect", state);
      },
    });
    await h.internal.execute(h.envelope(), h.lease);
    const result = h.replies.at(-1)?.result as {
      status: string;
      effectState: string;
    };
    assert.equal(result.status, state);
    assert.equal(
      result.effectState,
      state === "UNKNOWN" ? "POSSIBLE" : "PARTIAL",
    );
  }
});

test("RuntimeTools starts UNQUALIFIED and keeps SCOPE_DENIED distinct from capability failure", async () => {
  const fakeDoc = { querySelector: () => ({}) } as unknown as Document;
  const runtime = new RuntimeTools({}, new MemoryStore(), fakeDoc, "self.onmessage=()=>{};", {
    capture: async () => { throw new Error("not invoked"); },
  });
  try {
    const vfs = { prefix: "perch:binding-v2:inst:ws:1:1:" + "a".repeat(64) + ":epoch:1", adapter: { snapshot: async () => ({ revision: "sha256:" + "a".repeat(64) }) } } as unknown as VirtualFileSystem;
    const before = runtime.developmentCapabilities(vfs);
    assert.equal(before.compute, "UNQUALIFIED");
    assert.equal(before.capture, "UNQUALIFIED");
    await assert.rejects(
      () => runtime.callDevelopment({
        envelope: {
          version: 2, target: "w2.ws.1.1", operationKey: "k2.1.550e8400-e29b-41d4-a716-446655440000",
          connectorId: "c", grantId: "g", assignmentGeneration: 1, bindingGeneration: 1,
          policyRevision: 1, permissionRevision: 1, operationId: "op1", workspaceId: "ws",
          epoch: 1, bindingRevision: 1, tabInstanceId: "tab", deadlineMs: Date.now() + 10000,
          tool: "execute_js", args: { js: "return 1;", timeoutMs: 1000, access: { read: ["main.pjs"] } },
          permissions: ["COMPUTE"], traceId: "t1",
        },
        vfs, signal: AbortSignal.timeout(10000), assertCurrent: async () => {},
        transferCapture: async (x) => x, permit: async () => {}, recordStep: async () => {}, additional: async () => undefined,
      }),
      (error: unknown) => !!error && typeof error === "object" && "code" in error && (error as { code: string }).code === "SCOPE_DENIED",
    );
    const afterDenied = runtime.developmentCapabilities(vfs);
    assert.equal(afterDenied.compute, "UNQUALIFIED", "SCOPE_DENIED must not mark compute as TEMPORARY_FAILURE");
  } finally {
    runtime.dispose();
  }
});

test("controller capture_page_image uploads strictly scoped 5-field BrowserImageScope", async () => {
  const pngBytes = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR4nGNgAAIAAAUAAXpeqz8AAAAASUVORK5CYII=", "base64");
  const h = harness({
    permissions: ["PREVIEW_CONTROL", "CAPTURE_PREVIEW"],
    callDevelopment: async () => ({
      content: [{ type: "image", mimeType: "image/png", data: pngBytes.toString("base64") }],
      width: 1,
      height: 1,
    }),
  });
  await h.internal.execute(
    h.envelope({
      tool: "capture_page_image",
      args: { format: "png" },
      permissions: ["PREVIEW_CONTROL", "CAPTURE_PREVIEW"],
    }),
    h.lease,
  );
  const imageCalls = h.tabCalls.filter((c) => c.path === "/api/v1/tab/image");
  assert.equal(imageCalls.length, 3);
  assert.deepEqual(Object.keys(imageCalls[0]!.body).sort(), [
    "action", "bindingRevision", "byteLength", "epoch", "height", "index",
    "mimeType", "operationId", "sha256", "tabInstanceId", "width", "workspaceId",
  ]);
  for (const forbidden of ["connectorId", "grantId", "operationKey", "target", "tool", "args", "permissions"]) {
    assert.equal(forbidden in imageCalls[0]!.body, false, `Unexpected envelope field ${forbidden}`);
  }
  const terminal = h.replies.at(-1)?.result as { status: string; data: { content: unknown[] } };
  assert.equal(terminal.status, "SUCCEEDED");
  assert.equal((terminal.data.content[0] as { imageTransfer?: unknown }).imageTransfer !== undefined, true);
});
