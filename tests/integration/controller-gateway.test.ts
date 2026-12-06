import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { GatewayTransport } from "../../apps/extension/src/transport.js";
import { BrowserController } from "../../apps/extension/src/controller.js";
import { MemoryStore } from "../../apps/extension/src/storage.js";
import { NativeAdapter } from "../../apps/extension/src/adapter.js";
test(
  "controller refuses retired non-v2 gateway dispatch without modifying native source",
  { timeout: 30000 },
  async () => {
    const result = await build({
      entryPoints: ["apps/gateway/src/index.ts"],
      bundle: true,
      write: false,
      platform: "browser",
      format: "esm",
      target: "es2022",
      external: ["cloudflare:*", "node:*"],
    });
    const issuer = "https://controller.example.workers.dev",
      secret = "synthetic-bootstrap-".padEnd(64, "x");
    const mf = new Miniflare({ cf: false, outboundService: () => { throw new Error("OFFLINE_FIXTURE_NETWORK_DENIED"); },
      modules: true,
      script: result.outputFiles[0]!.text,
      compatibilityDate: "2026-07-30",
      compatibilityFlags: ["nodejs_compat", "global_fetch_strictly_public"],
      kvNamespaces: ["OAUTH_KV"],
      durableObjects: {
        REGISTRY: { className: "Registry", useSQLite: true },
        WORKSPACES: { className: "Workspace", useSQLite: true },
      },
      bindings: { BOOTSTRAP_SECRET: secret, ISSUER_URL: issuer },
    });
    const store = new MemoryStore(),
      transport = new GatewayTransport(store, ((
        url: Parameters<typeof fetch>[0],
        init?: Parameters<typeof fetch>[1],
      ) =>
        mf.dispatchFetch(
          String(url),
          init as never,
        )) as unknown as typeof fetch);
    let pjs = "output = original";
    const page = {
      app: {
        data: { generator: { id: "fixture-generator", name: "fixture" } },
      },
      aiAgentActivityState: () => ({
        active: false,
        unknown: false,
        reason: "",
        queueHeldOnly: false,
      }),
      __aiGeneratorGuard: { blocked: () => false },
      __editorReady: true,
      __draftChoiceSettled: true,
      currentInterfaceMode: "edit",
      nativeHelperBusy: false,
      collaborationUnsynced: false,
      modelTextEditor: {
        state: { readOnly: false },
        getValue: () => pjs,
        setValue: (s: string) => {
          pjs = s;
        },
      },
      outputTemplateEditor: {
        state: { readOnly: false },
        getValue: () => "<p>[output]</p>",
        setValue: () => {},
      },
      srcState: {
        ready: async () => {},
        idle: async () => {},
        getDraftId: () => "",
        list: () => ({}),
        readFile: async () => new Uint8Array(),
        writeFile: async () => {},
        deleteFile: async () => {},
      },
    };
    const controller = new BrowserController(
      new NativeAdapter(page),
      store,
      transport,
    );
    try {
      await transport.pair(issuer, secret);
      const w = (await transport.request("POST", "/api/v1/admin/workspaces", {
        label: "Controller fixture",
      })) as Record<string, unknown>;
      const binding = {
        generatorId: "fixture-generator",
        slug: "fixture",
        draftId: "",
        browserInstallationId: await transport.installationId(),
      };
      const bound = (await transport.request("POST", `/api/v1/admin/workspaces/${w.id}/bind`, {
        expectedRevision: w.revision,
        binding,
      })) as Record<string, unknown>;
      const lease = (await transport.tab("/api/v1/tab/claim", {
        workspaceId: w.id,
        binding,
        tabInstanceId: controller.tabInstanceId,
        adapterVersion: "1",
      })) as { epoch: number; bindingRevision: number; tabInstanceId: string; leaseCredential: string; expiresAt: number; permissions: string[] };
      const leaseObj = { ...lease, workspaceId: String(w.id) };
      const internal = controller as unknown as { lease: unknown; stopped: boolean; execute(raw: unknown, lease: unknown): Promise<void> };
      internal.lease = leaseObj;
      internal.stopped = false;
      await assert.rejects(
        internal.execute(
          { version: 1, operationId: "op", workspaceId: w.id, epoch: lease.epoch, bindingRevision: bound.bindingRevision },
          leaseObj,
        ),
        (error: unknown) => !!error && typeof error === "object" && "code" in error && error.code === "UPGRADE_REQUIRED",
      );
      assert.equal(pjs, "output = original");
    } finally {
      await controller.pause();
      await mf.dispose();
    }
  },
);

test('bundled v2 controller obtains one permit and publishes through the real local MCP and scoped lease', {timeout:30000}, async()=>{
  const { createCapacityHarness }=await import('./gateway-capacity-harness.js');
  const { issueSyntheticToken, syntheticMcp, syntheticMcpResult }=await import('../fixtures/optimization-client.js');
  const h=await createCapacityHarness(1,{DEVELOPMENT_CONTRACT_V2_ENABLED:'true',DEVELOPMENT_CONTRACT_V2_EXECUTION_ENABLED:'true'});
  const f=h.fixtures[0]!;
  const admin='/api/v1/admin';
  const store=new MemoryStore();
  await store.set('perch:pairing',h.syntheticPairing());
  await store.set("perch:installation-id","capacity-browser");
  const transport=new GatewayTransport(store,((url: Parameters<typeof fetch>[0],init?:Parameters<typeof fetch>[1])=>
    h.mf.dispatchFetch(String(url),init as never)) as unknown as typeof fetch);
  await transport.initialize();
  const { default: vm }=await import('node:vm');
  const bundled=await build({stdin:{contents:`export {BrowserController} from './apps/extension/src/controller.ts';
    export {NativeAdapter} from './apps/extension/src/adapter.ts';
    export {BrowserError} from './apps/extension/src/native-types.ts';`,resolveDir:process.cwd()},
    bundle:true,write:false,format:'iife',globalName:'V2Fixture',platform:'browser',target:'firefox128'});
  const realm=vm.createContext({TextEncoder,TextDecoder,crypto,console,fetch:()=>{throw new Error('NO_NETWORK');},
    setTimeout,clearTimeout,setInterval,clearInterval,AbortController,AbortSignal,structuredClone,atob,btoa,URL,performance,
    Uint8Array,ArrayBuffer});
  vm.runInContext(bundled.outputFiles[0]!.text,realm);
  const {BrowserController:Controller,NativeAdapter:Adapter,BrowserError:StorageFault}=realm.V2Fixture as
    {BrowserController:typeof BrowserController;NativeAdapter:typeof NativeAdapter;
      BrowserError:typeof import('../../apps/extension/src/native-types.js').BrowserError};
  const adapter=new Adapter({
    app:{data:{generator:{id:f.binding.generatorId!,name:f.binding.slug!}}},
    modelTextEditor:{state:{readOnly:false},getValue:()=> 'fixture',setValue:()=>undefined},
    outputTemplateEditor:{state:{readOnly:false},getValue:()=>'',setValue:()=>undefined},
    srcState:{ready:async()=>undefined,idle:async()=>undefined,getDraftId:()=>'',list:()=>[],
      readFile:()=>new Uint8Array(),writeFile:()=>undefined,deleteFile:()=>undefined},
    __editorReady:true,__draftChoiceSettled:true,currentInterfaceMode:'edit',
    aiAgentActivityState:()=>({active:false,unknown:false,reason:''}),__aiGeneratorGuard:{blocked:()=>false},
  });
  const controller=new Controller(adapter,store,transport);
  try {
    const current=await h.get(admin+'/workspaces/'+f.workspaceId);
    const a=await h.get(admin+'/agents/'+f.agentId);
    const upgraded=await h.request(admin+'/connectors/'+f.agentId+'/upgrade',{
      expectedRevision:a.revision,expectedWorkspaceRevision:current.revision,acknowledgeReauthorization:true,
    });
    const w=upgraded.workspace as Record<string,unknown>;
    await controller.attach(w);
    const target='w2.'+w.id+'.'+w.assignmentGeneration+'.'+w.bindingGeneration;
    const token=await issueSyntheticToken(h,f);
    const operationKey='k2.'+Date.now()+'.'+crypto.randomUUID();
    const args={target,operationKey,files:[{path:'scratch/fixture.txt',encoding:'utf8',content:'fixture',ifAbsent:true}]};
    const admitted=await syntheticMcp(h,f,token,'write',args);
    assert.ok(admitted.operationId);
    let last:Record<string,unknown>={};
    for(let attempt=0;attempt<120;attempt++){
      last=await syntheticMcp(h,f,token,'operation_status',{target,operationKey});
      if(last.phase==='SUCCEEDED')break;
      if(['REJECTED','PARTIAL','UNKNOWN'].includes(String(last.phase)))break;
      await new Promise(resolve=>setTimeout(resolve,100));
    }
    assert.equal(last.phase,'SUCCEEDED',JSON.stringify({last,controller:controller.diagnostics()}));
    assert.equal(last.effectState,'KNOWN');
    const writeRow=await store.get<{result?:{effectState?:string}}>((await store.list()).find(key=>key.endsWith(':operation:'+admitted.operationId))!);
    assert.equal(writeRow?.result?.effectState,'VERIFIED');
    const readKey='k2.'+Date.now()+'.'+crypto.randomUUID();
    const read=await syntheticMcp(h,f,token,'read',{target,operationKey:readKey,waitMs:10000,files:[{path:'main.pjs'}]});
    const readResult=read.phase==='SUCCEEDED'?read:await syntheticMcp(h,f,token,'operation_status',{target,operationKey:readKey,waitMs:10000});
    assert.equal(readResult.phase,'SUCCEEDED',JSON.stringify(readResult));
    assert.equal(readResult.effectState,'NONE');
    const readRow=await store.get<{result?:{effectState?:string}}>((await store.list()).find(key=>key.endsWith(':operation:'+readResult.operationId))!);
    assert.equal(readRow?.result?.effectState,'NONE','Pure read must not persist a verified mutation');
    const replay=await syntheticMcp(h,f,token,'write',args);
    assert.equal(replay.operationId,admitted.operationId);
    const keys=await store.list();
    assert.ok(keys.some(key=>key.includes(':binding-v2:')&&key.endsWith(':root:local')));
    assert.ok(!keys.some(key=>key.startsWith('perch:workspace:'+w.id+':')));
    // Simulate the privileged retention broker losing acknowledgement after
    // a storage mutation may have committed. Do not classify it as NONE.
    store.pruneBindingTransfers=async()=>{throw new StorageFault('STORAGE_EFFECT_UNKNOWN','Synthetic storage acknowledgement loss');};
    const uncertainKey='k2.'+Date.now()+'.'+crypto.randomUUID();
    const uncertainArgs={target,operationKey:uncertainKey,waitMs:10000,mode:'start',path:'scratch/uncertain',totalBytes:0,encoding:'utf8',ifAbsent:true,sha256:'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'};
    const {structuredContent:initial,isError}=await syntheticMcpResult(h,f,token,'write',uncertainArgs);
    assert.equal(isError,initial.phase==='UNKNOWN',JSON.stringify(initial));
    const uncertain=initial.phase==='UNKNOWN'?initial:await syntheticMcp(h,f,token,'operation_status',{target,operationKey:uncertainKey,waitMs:10000});
    assert.equal(uncertain.phase,'UNKNOWN',JSON.stringify(uncertain));
    assert.equal(uncertain.effectState,'UNKNOWN');
    const uncertainRow=await store.get<{result?:{status?:string;effectState?:string;error?:{code?:string;retryable?:boolean}}}>((await store.list()).find(key=>key.endsWith(':operation:'+uncertain.operationId))!);
    assert.equal(uncertainRow?.result?.status,'UNKNOWN');
    assert.equal(uncertainRow?.result?.effectState,'POSSIBLE');
    assert.equal(uncertainRow?.result?.error?.code,'EFFECT_UNKNOWN');
    assert.equal(uncertainRow?.result?.error?.retryable,false);
    assert.equal((await syntheticMcp(h,f,token,'write',uncertainArgs,true)).operationId,uncertain.operationId);
  } finally {
    await controller.pause();
    await h.close();
  }
});
