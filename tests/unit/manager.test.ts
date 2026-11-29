import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { mountManager, exportSafeSettings, renderResourcePreview, lineDiff, approvalPollingDelay, type ManagerClient } from '../../apps/extension/src/editor-manager';
import { managerStyles } from '../../apps/extension/src/manager.css';
function fixture(overrides: Partial<ManagerClient> = {}, synthetic = true) {
    const dom = new JSDOM('<!doctype html><html><body><input id="native-editor" value="untouched"></body></html>', { url: 'https://perchance.org/synthetic#edit', pretendToBeVisual: true });
    const requests: {
        method: string;
        path: string;
        body: any;
    }[] = [], copies: string[] = [], downloads: {
        name: string;
        data: string | Uint8Array;
        mime: string;
    }[] = [];
    const resource = { id: 'test-skill', title: 'Test skill', kind: 'skill', description: 'Synthetic original', body: '# Existing\nunchanged', files: { 'reference.txt': 'safe' }, revision: 1, enabled: true, dependencies: [], provenance: 'Synthetic', license: 'MIT' };
    const drafts = new Map<string, string>();
    const w = { id: 'workspace-1', label: '<img src=x onerror=alert(1)>', revision: 1, bindingRevision: 1, binding: null, permissions: ['READ_SOURCE'], paused: false };
    const a = { id: 'agent/one', label: '<script>bad()</script>', workspaceId: 'workspace-1', revision: 1, endpoint: 'https://attacker.example/?token=should-not-be-used' };
    const client: ManagerClient = {
        configuration: () => ({ origin: 'https://gateway.example.workers.dev', paired: true, browserInstallationId: 'installation-1' }),
        request: async (method, path, body) => {
            requests.push({ method, path, body });
            if (path.endsWith('/state'))
                return { revision: 1, policyRevision: 2, paused: false, version: '0.1.0', schemaVersion: 1 };
            if (path.endsWith('/workspaces'))
                return { items: [w], revision: 1 };
            if (path.endsWith('/agents'))
                return { items: [a], revision: 1 };
            if (path.endsWith('/resources/test-skill/history'))
                return { items: [resource], revision: 1 };
            if (path.endsWith('/resources/test-skill'))
                return resource;
            if (path.endsWith('/resources'))
                return { items: [resource], revision: 3 };
            return { items: [], revision: 1 };
        },
        health: async () => ({ version: '0.1.0', compatible: true }), pair: async () => { }, currentIdentity: async () => ({ generatorId: 'generator-1', slug: 'synthetic', draftId: '', browserInstallationId: 'installation-1' }),
        copy: async (text) => { copies.push(text); }, download: (name, data, mime) => { downloads.push({ name, data, mime }); }, drafts: { get: async (key) => drafts.get(key), set: async (key, v) => { drafts.set(key, v); }, delete: async (key) => { drafts.delete(key); } }, ...overrides,
    };
    let captured: ShadowRoot | undefined;
    const attachShadow = dom.window.Element.prototype.attachShadow;
    dom.window.Element.prototype.attachShadow = function (options) { const shadow = attachShadow.call(this, options); captured = shadow; return shadow; };
    const handle = mountManager({ document: dom.window.document, version: '0.1.0', client, ...(synthetic ? { synthetic: true as const } : {}) });
    const root = dom.window.document.querySelector('[data-perch-mcp-manager]')!.shadowRoot ?? captured!;
    return { dom, handle, client, root, requests, copies, downloads, drafts, resource };
}
const tick = () => new Promise<void>(resolve => setTimeout(resolve, 0));
async function until(predicate: () => boolean) { for (let i = 0; i < 100; i++) {
    if (predicate())
        return;
    await tick();
} assert.fail('Expected UI condition did not arrive'); }
function click(root: ShadowRoot, label: string) { const b = [...root.querySelectorAll('button')].find(b => b.textContent === label); assert.ok(b, `button ${label}`); b.click(); }
test('manager uses scoped one-scroll layout and closes without changing native editor', async () => {
    const f = fixture();
    await f.handle.open();
    assert.match(managerStyles, /\.body\{overflow:auto/);
    assert.match(managerStyles, /dialog\{[^}]*overflow:hidden/);
    assert.doesNotMatch(managerStyles, /overflow:auto[^}]*textarea/);
    assert.equal(f.dom.window.document.querySelector<HTMLInputElement>('#native-editor')!.value, 'untouched');
    const dialog = f.root.querySelector('dialog')!;
    assert.ok(dialog.hasAttribute('open'));
    dialog.dispatchEvent(new f.dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    assert.equal(dialog.hasAttribute('open'), false);
    assert.equal(f.dom.window.document.documentElement.style.overflow, '');
    f.handle.destroy();
    assert.equal(f.dom.window.document.querySelector('[data-perch-mcp-manager]'), null);
});
test('hostile labels stay text and connector copies use configured origin and encoded Agent ID', async () => {
    const f = fixture();
    await f.handle.open('Agents');
    assert.equal(f.root.querySelector('script'), null);
    assert.equal(f.root.querySelector('img'), null);
    click(f.root, 'Copy URL');
    await until(() => f.copies.length === 1);
    assert.equal(f.copies[0], 'https://gateway.example.workers.dev/mcp/agent%2Fone');
    assert.doesNotMatch(f.root.textContent ?? '', /should-not-be-used/);
    assert.match(f.root.textContent ?? '', /<script>bad\(\)<\/script>/);
});
test('setup validates origin before isolated credential prompt and never renders a bootstrap secret', async () => {
    let attempted = 0, prompts = 0;
    const f = fixture({ configuration: () => ({ origin: '', paired: false }), promptSecret: async purpose => { assert.equal(purpose, 'bootstrap'); prompts++; return 'x'.repeat(44); }, pair: async (_origin, secret) => { assert.equal(secret, 'x'.repeat(44)); assert.equal(f.root.querySelector('input[type=password]'), null); attempted++; throw new Error('Pair failed'); } });
    await f.handle.open('Settings');
    const origin = f.root.querySelector<HTMLInputElement>('[aria-label="Gateway HTTPS origin"]')!;
    assert.equal(f.root.querySelector('input[type=password]'), null);
    origin.value = 'https://gateway.example.workers.dev/path';
    click(f.root, 'Pair installation'); await tick();
    assert.equal(attempted, 0); assert.equal(prompts, 0); assert.match(f.root.textContent ?? '', /without a path/);
    origin.value = 'https://gateway.example.workers.dev';
    click(f.root, 'Pair installation'); await until(() => attempted === 1);
    assert.equal(prompts, 1); assert.doesNotMatch(f.root.innerHTML, /x{44}/);
});
test('UI-LIB-01: Library authoring is absent under legacy, current and outage manager states', async () => {
  const f=fixture();
  await f.handle.open('Workspaces');
  const labels=()=>[...f.root.querySelectorAll('[role=tab]')].map(n=>n.textContent);
  assert.equal(labels().includes('Library'),false);
  for(const target of ['Agents','Recovery','Settings'] as const) {
    await f.handle.open(target);
    assert.equal(labels().includes('Library'),false);
    assert.equal([...f.root.querySelectorAll('button')].some(n=>n.textContent==='Publish revision'),false);
  }
  assert.equal(f.requests.some(x=>x.path.startsWith('/api/v1/admin/resources')),false);
  await assert.rejects(f.handle.open('Library' as never),/Unknown manager tab/);
  assert.equal(f.dom.window.document.querySelector<HTMLInputElement>('#native-editor')?.value,'untouched');
  f.handle.destroy();
});
test('UI-LIB-01: historical resource archive can be exported without restoring Resource UI', async()=>{
  const downloads: Array<{name:string,data:string|Uint8Array,mime:string}>=[];
  const f=fixture({exportResources:async()=>new Uint8Array([80,75,3,4]),download:(name,data,mime)=>{downloads.push({name,data,mime});}});
  const original=f.client.request;
  f.client.request=async(method,path,body,opts)=>{
    if(path.endsWith('/state'))return {revision:1,policyRevision:1,version:'0.3.0',assignmentContractVersion:2,libraryRevision:3};
    if(path.endsWith('/connectors'))return {items:[],revision:1};
    return original(method,path,body,opts);
  };
  await f.handle.open('Settings');
  await until(()=>[...f.root.querySelectorAll('button')].some(x=>x.textContent==='Export legacy Resource archive'));
  click(f.root,'Export legacy Resource archive');
  await until(()=>downloads.length===1);
  assert.equal(downloads[0]!.name,'perch-resource-archive.zip');
  assert.deepEqual(Array.from(downloads[0]!.data as Uint8Array),[80,75,3,4]);
  assert.equal([...f.root.querySelectorAll('[role=tab]')].some(x=>x.textContent==='Library'),false);
  assert.equal(f.requests.some(x=>x.path.startsWith('/api/v1/admin/resources')),false);
  f.handle.destroy();
});
test('Settings remains available offline and local stop never claims dispatched effects cancelled', async () => {
    let stopped = 0;
    const f = fixture({ request: async () => { throw new Error('Gateway unavailable'); }, pauseLocal: async () => { stopped++; } });
    await f.handle.open('Settings');
    assert.ok(f.root.querySelector('[aria-label="Gateway HTTPS origin"]'));
    assert.match(f.root.textContent ?? '', /Gateway unavailable/);
    click(f.root, 'Stop this document immediately');
    await until(() => stopped === 1);
    assert.match(f.root.textContent ?? '', /Previously dispatched effects may still complete/);
});
test('settings exports have an explicit allowlist and require fresh pairing/rebind', () => {
    const exported = JSON.parse(exportSafeSettings({ origin: 'https://gateway.example', paired: true, ...{ adminCredential: 'secret', executionCredential: 'secret2', browserInstallationId: 'private' } } as any, '0.1.0'));
    assert.deepEqual(Object.keys(exported).sort(), ['gatewayOrigin', 'requiresPairing', 'requiresRebind', 'schemaVersion', 'version']);
    assert.equal(exported.requiresPairing, true);
    assert.equal(exported.requiresRebind, true);
    assert.doesNotMatch(JSON.stringify(exported), /secret|private/);
});
test('Resource preview never parses active markup and line diff bounds output', () => {
    const dom = new JSDOM();
    const node = renderResourcePreview(dom.window.document, '# Title\n<img src=x onerror=alert(1)>\n<script>alert(1)</script>');
    assert.equal(node.querySelector('img,script'), null);
    assert.match(node.textContent ?? '', /<script>/);
    assert.deepEqual(lineDiff('a\nb', 'a\nc'), [{ kind: 'same', text: 'a' }, { kind: 'remove', text: 'b' }, { kind: 'add', text: 'c' }]);
    assert.equal(lineDiff('', Array(6000).fill('x').join('\n')).length, 2000);
});
test('Workspace pagination loads later pages and rejects inconsistent snapshots', async () => {
    const f = fixture();
    const delegate = f.client.request;
    let revision = 7;
    f.client.request = async (method, path, body) => { if (path === '/api/v1/admin/workspaces')
        return { items: [{ id: 'w-first', label: 'First page', revision: 1 }], revision: 7, cursor: '100' }; if (path === '/api/v1/admin/workspaces?cursor=100')
        return { items: [{ id: 'w-second', label: 'Second page', revision: 1 }], revision, cursor: null }; return delegate(method, path, body); };
    await f.handle.open('Workspaces');
    assert.match(f.root.textContent ?? '', /Second page/);
    revision = 8;
    await f.handle.refresh();
    assert.match(f.root.textContent ?? '', /Registry changed while paging/);
});
test('S10-004 Workspace detail reports verified revision provenance, last observed result and unknown Holds without extra requests',async()=>{
  const f=fixture();
  const original=f.client.request;
  const known='sha256:'+'a'.repeat(64);
  let calls=0;
  f.client.request=async(method,path,body,options)=>{
    calls++;
    if(path.endsWith('/state')) return {revision:1,policyRevision:2,version:'0.3.0',assignmentContractVersion:2};
    if(path.endsWith('/workspaces')) return {items:[{id:'w-studio',label:'Studio',revision:1,
      binding:{generatorId:'generator-1',draftId:'',slug:'studio',browserInstallationId:'installation-1'},
      connectorId:'c-studio',contractVersion:2,assignmentGeneration:1,bindingGeneration:1,
      sourceRevision:{value:known,verified:true},
      previewRevision:{value:known,verified:false},
      savedRevision:{value:null,verified:false},
      observation:{dirty:true,observedAt:Date.now(),epoch:1},epoch:1,permissions:['READ_SOURCE'],
      transition:null}],revision:1};
    if(path.endsWith('/connectors')) return {items:[{id:'c-studio',label:'Connector',
      revision:1,assignmentCount:1,permissionCeiling:['READ_SOURCE']}],revision:1};
    if(path.endsWith('/activity')) return {items:[{
      workspaceId:'w-studio',phase:'UNKNOWN',tool:'write',operationId:'held-source-1',timestamp:1
    }],revision:1};
    return original(method,path,body,options);
  };
  await f.handle.open('Workspaces');
  const summary=[...f.root.querySelectorAll('summary')].find(n=>n.textContent==='More actions')!;
  assert.ok(summary);
  const before=calls;
  const details=summary.parentElement as HTMLDetailsElement;details.open=true;
  assert.equal(calls,before,'Local evidence disclosure cannot poll the Gateway.');
  assert.match(details.textContent??'',/SourceRevision: sha256:a{64}/);
  assert.match(details.textContent??'',/PreviewRevision: UNKNOWN \(no verified native readback\)/);
  assert.match(details.textContent??'',/SavedRevision: UNKNOWN \(no verified native readback\)/);
  assert.match(details.textContent??'',/Last result: UNKNOWN/);
  assert.match(details.textContent??'',/In-flight\/Hold: UNKNOWN/);
  await f.handle.open('Activity');
  await f.handle.open('Workspaces');
  const latest=[...f.root.querySelectorAll('summary')].find(n=>n.textContent==='More actions')!.parentElement as HTMLDetailsElement;
  latest.open=true;
  assert.match(latest.textContent??'',/Last result \(observed .*\): UNKNOWN · write/);
  assert.match(latest.textContent??'',/In-flight\/Hold: UNKNOWN — inspect Recovery/);
  f.handle.destroy();
});

test('UI-STATE-01: late stale Gateway response never replaces the currently selected manager view',async()=>{
  const f=fixture();
  const original=f.client.request;
  let resolveOld:((value:unknown)=>void)|undefined;
  let reads=0;
  f.client.request=async(method,path,body,opts)=>{
    if(path==='/api/v1/admin/workspaces' && reads++===0)
      return new Promise(resolve=>{resolveOld=resolve;});
    return original(method,path,body,opts);
  };
  const previous=f.handle.open('Workspaces');
  await until(()=>resolveOld!==undefined);
  await f.handle.open('Agents');
  resolveOld!({items:[{id:'stale',label:'Stale Workspace',revision:1}],revision:1});
  await previous;
  await tick();
  assert.equal(f.root.querySelector('[role=tab][aria-selected=true]')?.textContent,'Connectors');
  assert.match(f.root.querySelector('[role=tabpanel]')?.textContent??'',/Connectors and OAuth/);
  assert.doesNotMatch(f.root.querySelector('[role=tabpanel]')?.textContent??'',/Stale Workspace/);
  f.handle.destroy();
});
test('uncertain-operation recovery requires evidence and explicit acknowledgement without replay', async () => {
    const resolutions: Record<string, unknown>[] = [];
    const f = fixture({ reconcileOperation: async (record) => { resolutions.push(record); } });
    const delegate = f.client.request;
    f.client.request = async (method, path, body) => path.endsWith('/activity') ? { items: [{ operationId: 'operation-uncertain', workspaceId: 'workspace-1', epoch: 3, bindingRevision: 2, tool: 'write', phase: 'UNKNOWN', timestamp: 1 }], revision: 1 } : delegate(method, path, body);
    await f.handle.open('Activity');
    click(f.root, 'Resolve uncertain operation…');
    click(f.root, 'Record operator resolution');
    await tick();
    assert.equal(resolutions.length, 0);
    assert.match(f.root.textContent ?? '', /explicit uncertainty acknowledgement/);
    f.root.querySelector<HTMLInputElement>('[aria-label="Inspection evidence (required)"]')!.value = 'Inspected current draft and independent provider source.';
    f.root.querySelector<HTMLInputElement>('.confirm input[type=checkbox]')!.checked = true;
    click(f.root, 'Record operator resolution');
    await until(() => resolutions.length === 1);
    assert.equal(resolutions[0]!.operationId, 'operation-uncertain');
    assert.equal(resolutions[0]!.phase, 'UNKNOWN');
    assert.match(String(resolutions[0]!.operatorEvidence), /Inspected current draft/);
    assert.equal(f.requests.some(r => /\/admit|\/reply|save_generator/.test(r.path)), false);
});

test('Operator host editor preserves prior allowlist on invalid input and saves validated exact hosts', async () => {
    let approved = ['perchance.org', 'user.uploads.dev'];
    const writes: string[][] = [];
    const f = fixture({ fetchHosts: async () => approved, setFetchHosts: async hosts => { writes.push(hosts); approved = hosts; } });
    await f.handle.open('Settings');
    await until(() => !f.root.querySelector<HTMLTextAreaElement>('[aria-label="Exact approved public hostnames"]')!.disabled);
    const area = f.root.querySelector<HTMLTextAreaElement>('[aria-label="Exact approved public hostnames"]')!;
    assert.match(f.root.textContent ?? '', /cannot independently attest DNS addresses/);
    for (const invalid of ['*.trusted.net', '127.0.0.1', 'localhost', 'service.internal', 'https://trusted.net/path', 'trusted.net:443', 'trusted.net/path', 'user@trusted.net']) {
        area.value = invalid;
        click(f.root, 'Save approved fetch hosts');
        await tick();
        assert.deepEqual(approved, ['perchance.org', 'user.uploads.dev']);
        assert.equal(writes.length, 0);
    }
    area.value = 'PERCHANCE.ORG\nuser.uploads.dev\nassets.trusted.net\nassets.trusted.net';
    click(f.root, 'Save approved fetch hosts');
    await until(() => writes.length === 1);
    assert.deepEqual(approved, ['perchance.org', 'user.uploads.dev', 'assets.trusted.net']);
    assert.match(f.root.textContent ?? '', /Existing permissions still apply/);
});

test('credential recovery requires specific revocation approval and keeps prompted secret outside DOM', async () => {
    let attempts = 0, prompts = 0;
    const f = fixture({ configuration: () => ({ origin: 'https://gateway.example.workers.dev', paired: false }), promptSecret: async purpose => { assert.equal(purpose, 'recovery'); prompts++; return 'R'.repeat(43); }, recover: async (_origin, secret) => { attempts++; assert.equal(f.root.querySelector('input[type=password]'), null); assert.doesNotMatch(f.root.innerHTML, /R{43}/); assert.equal(secret, 'R'.repeat(43)); throw new Error('Recovery rejected'); } });
    await f.handle.open('Settings');
    const approval = f.root.querySelector<HTMLInputElement>('[aria-label="Approve recovery revocation"]')!;
    assert.match(f.root.textContent ?? '', /First rotate RECOVERY_SECRET/);
    assert.equal(f.root.querySelector('input[type=password]'), null);
    click(f.root, 'Confirm credential recovery'); await tick();
    assert.equal(attempts, 0); assert.equal(prompts, 0);
    approval.checked = true; click(f.root, 'Confirm credential recovery'); await until(() => attempts === 1);
    assert.equal(prompts, 1); assert.equal(approval.checked, false);
    assert.match(f.root.textContent ?? '', /Recovery rejected/); assert.doesNotMatch(f.root.innerHTML, /R{43}/);
});
test('cancelled isolated credential prompts never call pairing or recovery', async () => {
    let pairs = 0, recoveries = 0;
    const f = fixture({ configuration: () => ({ origin: 'https://gateway.example.workers.dev', paired: false }), promptSecret: async () => null, pair: async () => { pairs++; }, recover: async () => { recoveries++; } });
    await f.handle.open('Settings');
    click(f.root, 'Pair installation'); await tick();
    assert.equal(pairs, 0); assert.match(f.root.textContent ?? '', /Pairing cancelled/);
    f.root.querySelector<HTMLInputElement>('[aria-label="Approve recovery revocation"]')!.checked = true;
    click(f.root, 'Confirm credential recovery'); await tick();
    assert.equal(recoveries, 0); assert.match(f.root.textContent ?? '', /Recovery cancelled/);
    assert.equal(f.root.querySelector('input[type=password]'), null);
});

test('production manager closes its ShadowRoot and refuses page-created UI events', async () => {
    let prompts = 0, pairs = 0;
    const f = fixture({ configuration: () => ({ origin: 'https://gateway.example.workers.dev', paired: false }), promptSecret: async () => { prompts++; return 'x'.repeat(43); }, pair: async () => { pairs++; } }, false);
    assert.equal(f.dom.window.document.querySelector('[data-perch-mcp-manager]')!.shadowRoot, null);
    // Test instrumentation captured the closed root; page-created events still have no authority.
    click(f.root, 'Perch MCP · unpaired');
    await tick();
    assert.equal(f.root.querySelector('dialog')!.hasAttribute('open'), false);
    assert.equal(f.requests.length, 0);
    await f.handle.open('Settings'); // Only an internal controller/menu invocation may open programmatically.
    click(f.root, 'Pair installation');
    f.root.querySelector('nav')!.dispatchEvent(new f.dom.window.KeyboardEvent('keydown', { key: 'Home', bubbles: true }));
    await tick();
    assert.equal(prompts, 0); assert.equal(pairs, 0); assert.equal(f.requests.length, 0);
    assert.equal(f.root.querySelector('[aria-selected=true]')!.textContent, 'Settings');
    assert.equal(f.root.querySelector('input[type=password]'), null);
});

test('unpublished Resource drafts export separately without replacing settings or canonical Library', async () => {
    const retained = { schemaVersion: 1, documents: [{ documentId: 'document-one', resourceId: 'skill-one', revision: 2, body: 'First unpublished operator text' }, { documentId: 'document-two', resourceId: 'skill-one', revision: 2, body: 'Concurrent unpublished operator text' }] };
    const f = fixture({ localDrafts: async () => retained });
    await f.handle.open('Settings');
    click(f.root, 'Export unpublished Resource drafts');
    await until(() => f.downloads.length === 1);
    assert.equal(f.downloads[0]!.name, 'perch-mcp-resource-drafts.json');
    assert.equal(f.downloads[0]!.mime, 'application/json');
    assert.deepEqual(JSON.parse(String(f.downloads[0]!.data)), retained);
    assert.equal(f.requests.some(r => r.method !== 'GET'), false);
    assert.match(f.root.textContent ?? '', /Published Resources and settings are unchanged/);
});

test('Recovery presents a single human-readable action, no unexplained evidence input, and preserves running holds',async()=>{
 const resolutions:Record<string,unknown>[]=[];
 const f=fixture({reconcileOperation:async op=>{resolutions.push(op);}});
 const delegate=f.client.request;
 f.client.request=async(method,path,body)=>path.endsWith('/recovery')?{
   schemaVersion:1,workspaceId:'workspace-1',activeLease:null,pendingClaimUntil:null,
   action:'RECONCILE',blockingOperations:[
     {operationId:'running-1',tool:'page_eval',phase:'RUNNING',epoch:4,bindingRevision:2,
       deadlineMs:Date.now()+30000,resolvable:false},
     {operationId:'unknown-1',tool:'save_generator',phase:'UNKNOWN',epoch:3,bindingRevision:2,
       deadlineMs:Date.now()-1000,resolvable:true}
   ]
 }:delegate(method,path,body);
 await f.handle.open('Recovery');
 assert.match(f.root.textContent??'',/Review needed/);
 assert.match(f.root.textContent??'',/running-1/);
 assert.match(f.root.textContent??'',/unknown-1/);
 assert.equal(f.root.querySelectorAll('input[type=text]').length,0);
 assert.equal(f.root.querySelectorAll('input[type=checkbox]').length,0);
 assert.equal([...f.root.querySelectorAll('button')].filter(b=>b.textContent==='I checked the result — continue').length,1);
 click(f.root,'I checked the result — continue');
 await until(()=>resolutions.length===1);
 assert.equal(resolutions[0]!.operationId,'unknown-1');
 assert.equal(resolutions[0]!.epoch,3);
 assert.equal(resolutions[0]!.bindingRevision,2);
 assert.match(String(resolutions[0]!.operatorEvidence),/acknowledged uncertain/);
 assert.equal(f.requests.some(x=>x.method!=='GET'),false);
});

test('Blocked Reconnect opens Recovery instead of stranding the operator at TAB_BUSY',async()=>{
 const identity={generatorId:'generator-1',slug:'synthetic',draftId:'',browserInstallationId:'installation-1'};
 const w={id:'workspace-1',label:'Synthetic',revision:1,bindingRevision:1,binding:identity,
   permissions:['READ_SOURCE'],paused:false};
 const f=fixture({probe:async()=>({ready:true,identity}),
   attach:async()=>{throw Object.assign(new Error('Active lease'),{code:'TAB_BUSY'});}});
 const delegate=f.client.request;
 f.client.request=async(method,path,body)=>{
   if(path.endsWith('/recovery'))return{
     workspaceId:'workspace-1',activeLease:{epoch:8,expiresAt:Date.now()+180000},
     pendingClaimUntil:null,action:'WAIT_FOR_LEASE',blockingOperations:[],
   };
   if(path.endsWith('/workspaces'))return{items:[w],revision:1};
   if(path.endsWith('/workspaces/workspace-1'))return w;
   return delegate(method,path,body);
 };
 await f.handle.open('Workspaces');
 click(f.root,'Reconnect');
 await until(()=>/Another editor has the lease/.test(f.root.textContent??''));
 assert.match(f.root.textContent??'',/Recovery/);
 assert.match(f.root.textContent??'',/Connection held \(TAB_BUSY\)/);
});
test('Recovery explains pending storage preparation without claiming empty holds or offering reconnect',async()=>{
 const f=fixture(),delegate=f.client.request;
 f.client.request=async(method,path,body)=>path.endsWith('/recovery')?{
  schemaVersion:1,workspaceId:'workspace-1',action:'WAIT_FOR_STORAGE',storagePreparing:true,
  blockingOperationsKnown:false,leaseClaimAvailable:false,blockingOperations:[],activeLease:null,
 }:delegate(method,path,body);
 await f.handle.open('Recovery');
 assert.match(f.root.textContent??'',/Storage preparation pending/);
 assert.match(f.root.textContent??'',/Preserve pending results/);
 assert.ok([...f.root.querySelectorAll('button')].some(b=>b.textContent==='Check again'));
 assert.equal([...f.root.querySelectorAll('button')].some(b=>b.textContent==='Connect now'),false);
 assert.equal(f.requests.some(row=>row.method!=='GET'),false);
});

test('Recovery acknowledges one local journal and never clears peers',async()=>{
 const acknowledgments:string[]=[];
 const f=fixture({
  localRecovery:async()=>({revision:'9:'+'b'.repeat(64),holds:[
   {id:'journal-a',kind:'SOURCE',state:'UNKNOWN',createdAt:1,paths:['main.pjs'],baseRevision:'old'},
   {id:'journal-b',kind:'IMPORT',state:'PARTIAL',createdAt:2,paths:['imports/x/main.pjs'],baseRevision:'old'}]}),
  resolveLocalHold:async(_workspace,journal,revision,evidence)=>{
   assert.equal(revision,'9:'+'b'.repeat(64));assert.match(evidence,/acknowledged/);
   acknowledgments.push(journal);
  },
 });
 const delegate=f.client.request;
 f.client.request=async(method,path,body)=>path.endsWith('/recovery')?{
   workspaceId:'workspace-1',activeLease:null,pendingClaimUntil:null,
   action:'RECONNECT',blockingOperations:[]
 }:delegate(method,path,body);
 await f.handle.open('Recovery');
 assert.match(f.root.textContent??'',/journal-a/);
 assert.match(f.root.textContent??'',/journal-b/);
 assert.equal(f.root.querySelectorAll('input[type=text]').length,0);
 assert.equal(f.root.querySelectorAll('input[type=checkbox]').length,0);
 click(f.root,'I checked these files — continue');
 await until(()=>acknowledgments.length===1);
 assert.deepEqual(acknowledgments,['journal-a']);
});

test('paused editor with exact native binding has one primary Connect action, no diagnostics wizard',async()=>{
 const identity={generatorId:'generator-1',slug:'synthetic',draftId:'',browserInstallationId:'installation-1'};
 const w={id:'workspace-1',label:'Current generator',revision:3,bindingRevision:2,
   binding:identity,permissions:['READ_SOURCE'],paused:false};
 const attached:unknown[]=[];
 const f=fixture({
  probe:async()=>({ready:true,identity}),
  attach:async target=>{attached.push(target);f.handle.setStatus({connection:'connected',workspace:'workspace-1'});},
 });
 const old=f.client.request;
 f.client.request=async(method,path,body)=>{
  if(path.endsWith('/workspaces'))return {items:[w],revision:3};
  if(path.endsWith('/workspaces/workspace-1'))return w;
  return old(method,path,body);
 };
 f.handle.setStatus({connection:'paused'});
 await f.handle.open('Workspaces');
 assert.match(f.root.textContent??'',/Connect the current editor/);
 assert.ok([...f.root.querySelectorAll('button')].some(b=>b.textContent==='Connect this editor'));
 click(f.root,'Connect this editor');
 await until(()=>attached.length===1);
 await until(()=>/Editor connected/.test(f.root.textContent??''));
 assert.equal((attached[0] as {id:string}).id,'workspace-1');
 assert.doesNotMatch(f.root.innerHTML,/Inspection evidence \(required\)/);
});

test('Connect explicitly resumes a paused Workspace and does not replay a lost PATCH acknowledgement',async()=>{
 const identity={generatorId:'generator-1',slug:'synthetic',draftId:'',browserInstallationId:'installation-1'};
 let paused=true,patchCount=0,attached=0;
 const w={id:'workspace-1',label:'Paused generator',revision:3,bindingRevision:2,
   binding:identity,permissions:['READ_SOURCE']};
 const f=fixture({probe:async()=>({ready:true,identity}),attach:async()=>{attached++;}});
 const old=f.client.request;
 f.client.request=async(method,path,body)=>{
  if(path.endsWith('/workspaces'))return {items:[{...w,paused}],revision:3};
  if(path.endsWith('/workspaces/workspace-1')&&method==='GET')return {...w,paused,revision:paused?3:4};
  if(path.endsWith('/workspaces/workspace-1')&&method==='PATCH'){
   patchCount++;assert.deepEqual(body,{expectedRevision:3,paused:false});
   paused=false;throw new Error('Lost response after committed pause change');
  }
  return old(method,path,body);
 };
 await f.handle.open('Workspaces');
 click(f.root,'Resume Workspace and connect');
 await until(()=>attached===1);
 assert.equal(patchCount,1,'a lost acknowledgement must cause GET reconciliation, not a second write');
 assert.equal(paused,false);
});

test('matching native Generator with changed installation ID offers explicit Rebind, not a bad lease claim',async()=>{
 const identity={generatorId:'generator-1',slug:'synthetic',draftId:'',browserInstallationId:'old-browser'};
 const w={id:'workspace-1',label:'Reinstalled browser',revision:7,bindingRevision:4,
   binding:identity,permissions:['READ_SOURCE'],paused:false};
 let attachCount=0;
 const f=fixture({probe:async()=>({ready:true,identity}),attach:async()=>{attachCount++;}});
 const old=f.client.request;
 f.client.request=async(method,path,body)=>{
  if(path.endsWith('/workspaces'))return {items:[w],revision:7};
  return old(method,path,body);
 };
 await f.handle.open('Workspaces');
 assert.match(f.root.textContent??'',/saved browser installation differs/);
 assert.ok([...f.root.querySelectorAll('button')].some(b=>b.textContent==='Rebind this editor'));
 assert.equal(attachCount,0);
});


test('UI-OFFLINE-04: local filtering and sorting never issue additional Gateway requests', async()=>{
  const f=fixture();
  const old=f.client.request;
  f.client.request=async(method,path,body,opts)=>{
    if(path==='/api/v1/admin/workspaces')
      return {items:[{id:'w1',label:'Alpha',revision:1,permissions:[],paused:false,binding:null},
                     {id:'w2',label:'Bravo',revision:1,permissions:[],paused:false,binding:null}],revision:1};
    return old(method,path,body,opts);
  };
  await f.handle.open('Workspaces');
  const baseline=f.requests.length;
  const filter=f.root.querySelector<HTMLInputElement>('[aria-label="Filter"]')!;
  assert.ok(filter);
  filter.value='Bravo';
  filter.dispatchEvent(new f.dom.window.Event('input',{bubbles:true}));
  assert.equal(f.root.querySelectorAll('tbody tr').length,1);
  assert.match(f.root.querySelector('tbody')?.textContent??'',/Bravo/);
  assert.equal(f.requests.length,baseline);
  const sort=[...f.root.querySelectorAll<HTMLButtonElement>('th button')].find(x=>x.textContent==='Workspace');
  assert.ok(sort);
  sort.click();
  assert.equal(f.requests.length,baseline);
  assert.equal(f.dom.window.document.querySelector<HTMLInputElement>('#native-editor')?.value,'untouched');
  f.handle.destroy();
});
test('UI-OFFLINE-02: outage preserves local stop, local diagnostics and identity without resource initialization', async()=>{
  let localStop=0;
  const f=fixture({pauseLocal:async()=>{localStop++;},diagnostics:()=>({events:[]}),
    request:async()=>{throw Object.assign(new Error('Daily quota exhausted'),{code:'GATEWAY_DEGRADED',status:503});}});
  await f.handle.open('Workspaces');
  assert.match(f.root.textContent??'',/Gateway unavailable/);
  await until(()=>/Current editor: synthetic/.test(f.root.textContent??''));
  assert.equal(f.root.querySelectorAll('[role=tab]').length,5);
  click(f.root,'Stop this document immediately');
  await until(()=>localStop===1);
  assert.match(f.root.textContent??'',/Local admissions stopped/);
  await f.handle.open('Recovery');
  assert.equal(f.root.querySelector('[role=tab][aria-selected=true]')?.textContent,'Recovery');
  assert.equal([...f.root.querySelectorAll('button')].some(x=>x.textContent==='Publish revision'),false);
  assert.equal([...f.root.querySelectorAll('button')].some(x=>x.textContent==='Export local diagnostics'),true);
  f.handle.destroy();
});

test('F22.07 background Connector view stops polling and invalidates mutation authority',async()=>{
  const f=fixture();
  let visibility:'visible'|'hidden'='visible';
  Object.defineProperty(f.dom.window.document,'visibilityState',{configurable:true,get:()=>visibility});
  await f.handle.open('Agents');
  assert.ok(f.requests.some(r=>r.path.endsWith('/approvals')));
  visibility='hidden';
  f.dom.window.document.dispatchEvent(new f.dom.window.Event('visibilitychange'));
  const calls=f.requests.length;
  const buttons=[...f.root.querySelectorAll<HTMLButtonElement>('[data-remote-mutation]')];
  assert.ok(buttons.every(b=>b.disabled));
  await new Promise(resolve=>setTimeout(resolve,30));
  assert.equal(f.requests.length,calls);
  visibility='visible';
  f.dom.window.document.dispatchEvent(new f.dom.window.Event('visibilitychange'));
  await until(()=>f.requests.length>calls);
  assert.equal(f.root.querySelector('[role=tab][aria-selected=true]')?.textContent,'Connectors');
  f.handle.destroy();
});

test('F22.07 and F26.04 consent polling stops at idle or bounded failure, while pending requests remain visible',()=>{
  assert.equal(approvalPollingDelay(0,0,0),4000);
  assert.equal(approvalPollingDelay(0,29999,0),4000);
  assert.equal(approvalPollingDelay(0,30000,0),null);
  assert.equal(approvalPollingDelay(0,3_600_000,0),null);
  assert.equal(approvalPollingDelay(1,3_600_000,0),4000);
  assert.equal(approvalPollingDelay(0,30000,1),8000);
  assert.equal(approvalPollingDelay(0,30000,2),16000);
  assert.equal(approvalPollingDelay(0,30000,4),60000);
  assert.equal(approvalPollingDelay(0,30000,5),null);
  assert.equal(approvalPollingDelay(0,30000,1,300000),300000);
  assert.equal(approvalPollingDelay(1,30000,5,300000),null);
});

test('F23 rollout Settings identifies disabled v2 execution and marks Gateway truth unknown during outage',async()=>{
  const f=fixture();
  const original=f.client.request;
  f.client.request=async(method,path,body,options)=>{
    if(path.endsWith('/state'))return {revision:3,policyRevision:2,version:'0.3.0',schemaVersion:1,
      assignmentContractVersion:2,rollout:{developmentContractV2Enabled:true,
        developmentContractV2ExecutionEnabled:false,canonicalStorageMode:'native',
        pushNotificationsEnabled:false,binaryPayloadsEnabled:true,admissionBudgetEnabled:false,
        oauthGrantPersistence:'UNTIL_REVOKED',oauthAccessTokenTtlSeconds:24*86400,
        oauthAccessTokenQualification:'DEFAULT_BROWSER_TIMER_SAFE'}};
    if(path.endsWith('/connectors'))return {items:[],revision:3};
    return original(method,path,body,options);
  };
  await f.handle.open('Settings');
  assert.match(f.root.textContent??'',/Rollout and capability state/);
  assert.match(f.root.textContent??'',/Assignment contract: v2/);
  assert.match(f.root.textContent??'',/19-tool v2 execution: Disabled/);
  assert.match(f.root.textContent??'',/Canonical storage: native/);
  assert.match(f.root.textContent??'',/OAuth authorization: Until explicitly revoked/);
  assert.match(f.root.textContent??'',/OAuth access token: 24 days/);
  f.handle.setStatus({connection:'degraded',reason:'Quota exhausted'});
  assert.match(f.root.textContent??'',/Authoritative Gateway status: UNVERIFIED\/OFFLINE/);
  assert.match(f.root.textContent??'',/19-tool v2 execution: unknown/);
  f.handle.destroy();
});

test('F20 unbound Workspace never inherits stale heartbeat or dirty state',async()=>{
 const f=fixture();
 const original=f.client.request;
 f.client.request=async(method,path,body,options)=>{
  if(path.endsWith('/state'))return {revision:2,policyRevision:2,assignmentContractVersion:2,
    version:'0.3.0',schemaVersion:1};
  if(path.endsWith('/workspaces'))return {items:[{
    id:'unbound',label:'Reserved development slot',revision:1,
    contractVersion:2,binding:null,bindingRevision:2,bindingGeneration:2,
    assignmentGeneration:2,epoch:3,permissions:['READ_SOURCE'],paused:false,
    connectorId:null,observation:{epoch:3,dirty:false,observedAt:Date.now()},
  }],revision:1};
  if(path.endsWith('/connectors'))return {items:[],revision:1};
  return original(method,path,body,options);
 };
 await f.handle.open('Workspaces');
 const content=f.root.querySelector('tbody')?.textContent??'';
 assert.match(content,/No active Binding/);
 assert.match(content,/Dirty unknown/);
 assert.doesNotMatch(content,/Heartbeat recent|Draft clean/);
 f.handle.destroy();
});
test('OAUTH-PERSIST-01 manager displays permanent v2 Grant and exact revocation affordance',async()=>{
 const f=fixture();
 const original=f.client.request;
 f.client.request=async(method,path,body,options)=>{
  if(path.endsWith('/state'))return {revision:2,policyRevision:2,assignmentContractVersion:2,
    version:'0.3.0',schemaVersion:1};
  if(path.endsWith('/workspaces'))return {items:[],revision:1};
  if(path.endsWith('/connectors'))return {items:[{id:'connector-a',label:'ChatGPT',endpoint:'https://gateway.example.workers.dev/mcp/connector-a',
    contractVersion:2,revision:1,assignmentCount:0,permissionCeiling:['READ_SOURCE'],suspended:false}],revision:1};
  if(path.endsWith('/grants'))return {items:[{id:'grant-a',agentId:'connector-a',workspaceId:'',
    clientId:'client-a',state:'active',revision:1,contractVersion:2,expiresAt:null,
    audience:'https://gateway.example.workers.dev/mcp/connector-a',permissions:['READ_SOURCE']}],revision:1};
  return original(method,path,body,options);
 };
 await f.handle.open('Agents');
 await until(()=>/Authorized — until revoked/.test(f.root.textContent??''));
 assert.match(f.root.textContent??'',/ChatGPT/);
 assert.match(f.root.textContent??'',/Revoke Grant/);
 assert.doesNotMatch(f.root.querySelector('tbody')?.textContent??'',/expires null/);
 f.handle.destroy();
});

test('F18.04 expired pending approval stays visible as disabled and cannot execute any decision',async()=>{
  const now=Date.now();
  const connector={id:'connector-a',label:'Terminal Client',endpoint:'https://gateway.example.workers.dev/mcp/connector-a',
    contractVersion:2,permissionCeiling:['READ_SOURCE'],revision:3,assignmentCount:0,suspended:false};
  let mutations=0;
  const f=fixture({request:async(method,path,body)=>{
    if(method!=='GET'){mutations++;throw new Error('No decision may be dispatched');}
    if(path.endsWith('/state'))return {revision:3,policyRevision:3,version:'0.3.0',assignmentContractVersion:2};
    if(path.endsWith('/connectors'))return {items:[connector],revision:3};
    if(path.endsWith('/workspaces'))return {items:[],revision:3};
    if(path.endsWith('/approvals'))return {items:[{id:'approval-old',kind:'oauth',agentId:'connector-a',
      state:'pending',code:'ABCD-1234',audience:connector.endpoint,clientId:'client-a',redirectUri:'https://example.org/return',
      scope:['mcp'],permissionSnapshot:['READ_SOURCE'],revision:1,digest:'f'.repeat(64),expiresAt:now-1000}],revision:3};
    return {items:[],revision:3};
  }});
  await f.handle.open('Agents');
  await until(()=>/Expired — restart authorization/.test(f.root.textContent??''));
  const oldRow=[...f.root.querySelectorAll('tbody tr')].find(row=>row.textContent?.includes('approval-old') || row.textContent?.includes('ABCD-1234'));
  assert.ok(oldRow);
  assert.match(oldRow.textContent??'',/Expired — restart authorization/);
  const buttons=[...oldRow.querySelectorAll('button')];
  assert.deepEqual(buttons.map(b=>({name:b.textContent,disabled:b.disabled})),[
    {name:'Approve exact request',disabled:true},{name:'Deny',disabled:true}
  ]);
  for(const button of buttons)button.click();
  assert.equal(mutations,0);
  f.handle.destroy();
});
test('F22.03 table count and no-match state update without extra Gateway requests',async()=>{
  const f=fixture();
  const old=f.client.request;
  f.client.request=async(method,path,body,opts)=>{
    if(path.endsWith('/workspaces'))return {items:[
      {id:'w1',label:'Alpha',revision:1,permissions:[],paused:false,binding:null},
      {id:'w2',label:'Bravo',revision:1,permissions:[],paused:false,binding:null}],revision:1};
    return old(method,path,body,opts);
  };
  await f.handle.open('Workspaces');
  assert.match(f.root.textContent??'',/Showing 2 of 2 entries/);
  const count=f.root.querySelector<HTMLElement>('.table-count');
  assert.ok(count);
  assert.equal(count.getAttribute('aria-live'),'polite');
  const filter=f.root.querySelector<HTMLInputElement>('[aria-label="Filter"]')!;
  const baseline=f.requests.length;
  filter.value='Bravo';
  filter.dispatchEvent(new f.dom.window.Event('input',{bubbles:true}));
  assert.match(f.root.textContent??'',/Showing 1 of 2 entries/);
  filter.value='Not present';
  filter.dispatchEvent(new f.dom.window.Event('input',{bubbles:true}));
  assert.match(f.root.textContent??'',/Showing 0 of 2 entries/);
  assert.match(f.root.textContent??'',/No matching entries/);
  assert.equal(f.requests.length,baseline);
  f.handle.destroy();
});
