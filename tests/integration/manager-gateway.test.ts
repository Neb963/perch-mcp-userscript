import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build } from 'esbuild';
import { Miniflare } from 'miniflare';
import { JSDOM } from 'jsdom';
import { mountManager, type ManagerClient } from '../../apps/extension/src/editor-manager.js';
const tick = () => new Promise<void>(resolve => setTimeout(resolve, 10));
async function until(predicate: () => boolean) { for (let i = 0; i < 1500; i++) {
    if (predicate())
        return;
    await tick();
} assert.fail('Expected manager transition timed out'); }
function enabled(root: ShadowRoot, text: string) { return [...root.querySelectorAll('button')].find(b => b.textContent === text && !b.disabled); }
function click(root: ShadowRoot, text: string) { const button = enabled(root,text); assert.ok(button, `Missing enabled button: ${text}`); button.click(); }
function input(root: ShadowRoot, label: string): HTMLInputElement { const result = root.querySelector<HTMLInputElement>(`[aria-label="${label}"]`); assert.ok(result, `Missing field: ${label}`); return result; }
function resourceInput(value: Record<string, unknown>): Record<string, unknown> { const out: Record<string, unknown> = {}; for (const key of ['id', 'kind', 'title', 'description', 'body', 'files', 'enabled', 'dependencies', 'provenance', 'license', 'upstreamVersion'])
    if (value[key] !== undefined)
        out[key] = value[key]; return out; }
test('task-first console executes against real local Worker: pair, Workspace, Connector, assignment and exact Binding', { timeout: 60000 }, async () => {
    const dir = await mkdtemp(join(tmpdir(), 'perch-manager-worker-'));
    await build({ entryPoints: ['apps/gateway/src/index.ts'], bundle: true, format: 'esm', platform: 'browser', target: 'es2022', conditions: ['workerd', 'worker', 'browser'], outfile: join(dir, 'gateway.mjs'), external: ['node:*', 'cloudflare:*'], logLevel: 'silent' });
    const issuer = 'https://gateway.example.workers.dev', bootstrap = 'original-synthetic-bootstrap-secret-'.repeat(2);
    const mf = new Miniflare({ cf: false, outboundService: () => { throw new Error("OFFLINE_FIXTURE_NETWORK_DENIED"); }, modules: true, scriptPath: join(dir, 'gateway.mjs'), modulesRoot: dir, compatibilityDate: '2026-07-30', compatibilityFlags: ['nodejs_compat', 'global_fetch_strictly_public'], kvNamespaces: ['OAUTH_KV'], durableObjects: { REGISTRY: { className: 'Registry', useSQLite: true }, WORKSPACES: { className: 'Workspace', useSQLite: true } }, bindings: { BOOTSTRAP_SECRET: bootstrap, ISSUER_URL: issuer, DEVELOPMENT_CONTRACT_V2_ENABLED: 'true', DEVELOPMENT_CONTRACT_V2_EXECUTION_ENABLED: 'true', BINARY_PAYLOADS_ENABLED: 'true' } });
    const dom = new JSDOM('<!doctype html><html><body><textarea id="native-source">Original synthetic draft</textarea></body></html>', { url: 'https://perchance.org/synthetic#edit', pretendToBeVisual: true });
    let admin = '', execution = '', paired = false, attached = 0, copied = '';
    const drafts = new Map<string, string>();
    const client: ManagerClient = {
        configuration: () => ({ origin: issuer, paired, browserInstallationId: 'synthetic-installation' }),
        request: async (method, path, body, options) => { const response = await mf.dispatchFetch(issuer + path, { method, headers: { Authorization: `Bearer ${admin}`, 'Content-Type': 'application/json', ...(method === 'GET' ? {} : { 'Idempotency-Key': options?.idempotencyKey ?? crypto.randomUUID() }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }); const data = await response.json() as Record<string, unknown>; if (!response.ok)
            throw Object.assign(new Error(String(data.message)), data); return data; },
        health: async () => { const r = await mf.dispatchFetch(issuer + '/health'); return r.json(); },
        promptSecret: async purpose => purpose === 'bootstrap' ? bootstrap : null,
        pair: async (_origin, secret) => { const r = await mf.dispatchFetch(issuer + '/api/v1/admin/pair', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ bootstrapSecret: secret, browserInstallationId: 'synthetic-installation', issuer }) }); const data = await r.json() as {
            adminCredential?: string;
            executionCredential?: string;
            message?: string;
        }; if (!r.ok)
            throw new Error(data.message); admin = data.adminCredential!; execution = data.executionCredential!; paired = true; },
        currentIdentity: async () => ({ generatorId: 'synthetic-generator', slug: 'synthetic', draftId: '', browserInstallationId: 'synthetic-installation' }),
        bindingProof: async (workspace, binding) => {
            const response = await mf.dispatchFetch(issuer + '/api/v1/tab/rebind-proof', {method:'POST', headers:{Authorization:`Bearer ${execution}`, 'Content-Type':'application/json'},body:JSON.stringify({workspaceId:workspace.id,expectedRevision:workspace.revision,binding,tabInstanceId:'synthetic-document',adapterVersion:'2'})});
            const proof = await response.json() as Record<string,unknown>;
            assert.equal(response.status,200,JSON.stringify(proof));return proof;
        }, attach: async workspace => { attached++; manager.setStatus({connection:'connected',workspace:String(workspace.id)}); }, copy: async value => {copied=value;}, download: () => { }, drafts: { get: async (k) => drafts.get(k), set: async (k, v) => { drafts.set(k, v); }, delete: async (k) => { drafts.delete(k); } },
    };
    const manager = mountManager({ document: dom.window.document, version: '0.3.0', client, synthetic: true, operatorUi:true });
    const root = dom.window.document.querySelector('[data-perch-mcp-operator]')!.shadowRoot!;
    try {
        await manager.open('Settings');
        input(root, 'HTTPS gateway').value = issuer;
        assert.equal(root.querySelector('input[type=password]'), null);
        click(root, 'Pair new gateway');
        await until(() => paired && !!enabled(root,'Create Workspace'));
        assert.doesNotMatch(root.innerHTML, new RegExp(admin));
        input(root, 'Workspace name').value = 'Synthetic Workspace';
        click(root, 'Create Workspace');
        await until(() => !!root.textContent?.includes('Synthetic Workspace') && !!enabled(root,'Create Connector'));
        input(root, 'Connector name').value = 'Synthetic Connector';
        click(root, 'Create Connector');
        await until(() => !!enabled(root,'Assign Connector'));
        click(root, 'Assign Connector');
        await until(() => !!enabled(root,'Link this editor'));
        click(root, 'Link this editor');
        await until(() => attached === 1 && !!enabled(root,'Copy MCP URL'));
        const w = (await client.request('GET', '/api/v1/admin/workspaces') as {
            items: Record<string, unknown>[];
        }).items[0]!;
        const a = (await client.request('GET', '/api/v1/admin/connectors') as {
            items: Record<string, unknown>[];
        }).items[0]!;
        assert.equal(w.contractVersion,2);
        assert.equal(a.contractVersion,2);
        assert.equal(w.connectorId,a.id);
        assert.equal((w.binding as any).draftId, '');
        assert.equal((w.binding as any).generatorId, 'synthetic-generator');
        assert.deepEqual([...(w.permissions as string[])].sort(), ['PREVIEW_CONTROL', 'READ_SOURCE', 'WRITE_SOURCE']);
        click(root,'Copy MCP URL');
        await until(()=>copied===issuer+'/mcp/'+a.id);
        // UI-LIB-01 supersedes the historical interactive Resource editor.
        // Keep the v1 backend CAS regression as explicit synthetic admin traffic until C14/C15 disposition; the console must not expose it.
        assert.equal([...root.querySelectorAll('[role=tab]')].some(node=>node.textContent==='Library'),false);
        assert.equal([...root.querySelectorAll('button')].some(node=>node.textContent==='Publish revision'),false);
        const catalog = await client.request('GET', '/api/v1/admin/resources') as {
            items: Record<string, unknown>[]; revision:number;
        };
        const summary = catalog.items.find(r=>r.id==='perchance-platform');
        assert.ok(summary,'Explicit legacy API access retains seeded historical resources');
        const skill=await client.request('GET','/api/v1/admin/resources/perchance-platform') as Record<string,unknown>;
        assert.equal(typeof skill.body,'string');
        const next={...resourceInput(skill),body:String(skill.body)+'\nLegacy API CAS fixture.'};
        const published=await client.request('PUT','/api/v1/admin/resources/perchance-platform',
          {expectedRevision:skill.revision,resource:next}) as Record<string,unknown>;
        assert.equal(published.revision,Number(skill.revision)+1);
        assert.equal(published.body,next.body);
        for(const key of ['id','kind','title','description','license','provenance','upstreamVersion','dependencies','files'])
          assert.deepEqual(published[key],skill[key],`Legacy CAS preserves canonical ${key}`);
        await assert.rejects(client.request('PUT','/api/v1/admin/resources/perchance-platform',
          {expectedRevision:skill.revision,resource:next}),/conflict|revision|Resource/i);
        assert.equal([...root.querySelectorAll('button')].some(node=>node.textContent==='Publish revision'),false);
        manager.close();
        assert.equal(dom.window.document.querySelector<HTMLTextAreaElement>('#native-source')!.value, 'Original synthetic draft');
    }
    catch (error) {
        console.error('Manager error:', root.querySelector('[role=status]')?.textContent);
        throw error;
    }
    finally {
        manager.destroy();
        dom.window.close();
        await mf.dispose();
        await rm(dir, { recursive: true, force: true });
    }
});

test('bundled manager shows 30 scoped Workspaces and rebinds a clean Workspace with one action', {timeout: 30000},async()=>{
    const {createCapacityHarness}=await import('./gateway-capacity-harness.js');
    const h=await createCapacityHarness(0,{DEVELOPMENT_CONTRACT_V2_ENABLED:'true',DEVELOPMENT_CONTRACT_V2_EXECUTION_ENABLED:'true'});
    const dom = new JSDOM('<!doctype html><body></body>', {url:'https://perchance.org/new#edit',runScripts:'outside-only',pretendToBeVisual:true});
    try {
      const admin='/api/v1/admin';
      const workspaces=[];
      const state=await h.get(admin+'/state');
      const connector=await h.request(admin+'/connectors',{expectedRevision:state.revision,label:'Scoped Connector'});
      for (let i=0;i<30;i++) workspaces.push(await h.request(admin+'/workspaces',{contractVersion:2,label:'Scoped '+String(i).padStart(2,'0'),...(i===0?{connectorId:connector.id,expectedConnectorRevision:connector.revision}:{})}));
      const old=workspaces[0]!;
      const w=admin+'/workspaces/'+old.id;
      const oldBinding={generatorId:'old',slug:'old',draftId:'',browserInstallationId:'capacity-browser'};
      const proof=await h.executionRequest('/api/v1/tab/rebind-proof',{workspaceId:old.id,expectedRevision:old.revision,binding:oldBinding,
        tabInstanceId:'old-doc',adapterVersion:'2'});
      const assignedConnector=await h.get(admin+'/agents/'+connector.id);
      const bound=await h.request(w+'/rebind',{expectedRevision:old.revision,expectedConnectorRevision:assignedConnector.revision,binding:oldBinding,bindingProof:proof.proof});
      const lease=await h.executionRequest('/api/v1/tab/claim',{workspaceId:old.id,binding:oldBinding,
        tabInstanceId:'old-doc',adapterVersion:'2'});
      await h.request('/api/v1/tab/heartbeat',{workspaceId:old.id,epoch:lease.epoch,tabInstanceId:'old-doc',dirty:false},String(lease.leaseCredential));
      const compiled=await build({stdin:{contents:'export {mountManager} from "./apps/extension/src/editor-manager.ts";',resolveDir:process.cwd()},
        bundle:true,write:false,platform:'browser',format:'iife',globalName:'FixtureManager',target:'firefox128'});
      Object.assign(dom.window,{TextEncoder,TextDecoder});
      dom.window.eval(compiled.outputFiles[0]!.text);
      const mount=(dom.window as unknown as {FixtureManager:{mountManager:typeof mountManager}}).FixtureManager.mountManager;
      let attached: Record<string,unknown>|undefined, changed=0;
      const newBinding={generatorId:'new',slug:'new',draftId:'',browserInstallationId:'capacity-browser'};
      const client: ManagerClient={
        configuration:()=>({origin:'https://capacity.test',paired:true,browserInstallationId:'capacity-browser'}),
        request:async (method,path,body,options)=>{
          if (method==='GET') return h.get(path);
          if (path===w+'/rebind') changed++;
          return h.request(path,body,undefined,method,options?.idempotencyKey);
        },
        bindingProof:(workspace,binding)=>h.executionRequest('/api/v1/tab/rebind-proof',{workspaceId:workspace.id,
          expectedRevision:workspace.revision,binding,tabInstanceId:'test-tab',adapterVersion:'2'}),
        health:async()=>({schemaVersion:1}),pair:async()=>undefined,
        currentIdentity:async()=>newBinding,probe:async()=>({ready:true,identity:newBinding}),
        attach:async workspace=>{attached=workspace;},copy:async()=>undefined,download:()=>undefined,
      };
      const manager=mount({document:dom.window.document,version:'0.3.0',client,synthetic:true,operatorUi:true});
      const root=dom.window.document.querySelector('[data-perch-mcp-operator]')!.shadowRoot!;
      await manager.open('Workspaces');
      assert.equal(root.querySelectorAll('tbody tr:not(.compact-expanded)').length,30);
      assert.ok([...root.querySelectorAll('button')].some(button=>button.textContent==='Connectors'));
      assert.equal([...root.querySelectorAll('button')].some(button=>button.textContent==='Library'),false);
      click(root,'Link a different editor');
      await until(()=>attached?.bindingGeneration===Number(bound.bindingGeneration)+1);
      assert.equal(changed,1);
      assert.deepEqual(attached?.binding,newBinding);
      assert.ok(![...root.querySelectorAll('button')].some(button=>button.textContent==='Confirm change'));
      manager.destroy();
    } finally {dom.window.close();await h.close();}
});
