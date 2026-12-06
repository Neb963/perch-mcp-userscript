import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { build } from 'esbuild';
import { Miniflare, type MiniflareOptions } from 'miniflare';
import { developmentFixtureFlags } from '../fixtures/optimization-client.js';
import { readBrowserWorkerPackage } from '../fixtures/browser-worker-package.js';
import { encodeTarget } from '../../packages/contracts/src/target.js';

export const PUBLIC_ID = 'b95e4473dace29730b4433ad33b4c64c';
export const DEVELOPMENT_PERMISSIONS = [
  'READ_SOURCE', 'WRITE_SOURCE', 'PREVIEW_CONTROL', 'PREVIEW_EXECUTE', 'COMPUTE', 'CAPTURE_PREVIEW',
] as const;
interface BrowserPackagePaths {xpi:string;worker:string}

export interface BrowserFixture {
  readonly mf: Miniflare;
  readonly bootstrap: string;
  readonly recoverySecret: string;
  readonly extHost: string;
  readonly gatewayOrigin: 'https://capacity.test';
  readonly editorUrl: string;
  getPairing(): { adminCredential: string; executionCredential: string; browserInstallationId: string } | undefined;
  marionette(cmd: string, params?: Record<string, unknown>): Promise<Record<string, unknown>>;
  setContext(context: 'chrome' | 'content'): Promise<void>;
  getDebugDump(): Promise<string>;
  getBrowserConsoleErrors(): Promise<string[]>;
  getExtensionMeta(): Promise<{ id: string; version: string; permissions: string[]; active: boolean }>;
  openManager(): Promise<void>;
  restartBrowser(afterStop?:()=>void|Promise<void>): Promise<void>;
  replacePackages(paths:BrowserPackagePaths, afterStop?:()=>void|Promise<void>):Promise<void>;
  activateInManager(): Promise<{ initialState: string; activeState: string; debugText: string; recoveryText: string }>;
  approvePairingInManager(): Promise<string>;
  openEditor(url?: string): Promise<void>;
  clickLauncherAndPair(secret?: string): Promise<string>;
  waitForConnected(timeoutMs?: number, workspaceId?: string, minEpoch?: number): Promise<{ workspaceId: string; fresh: boolean; epoch: number; capabilities: Record<string, unknown> }>;
  adminRequest(method: 'GET' | 'POST' | 'PATCH', path: string, body?: unknown): Promise<Record<string, unknown>>;
  setupDevelopmentAssignment(permissions?: readonly string[], identity?: { generatorId: string; slug: string }): Promise<{
    connectorId: string;
    workspaceId: string;
    target: string;
    accessToken: string;
    grantId: string;
  }>;
  mcpCall(connectorId: string, accessToken: string, tool: string, args: Record<string, unknown>): Promise<{
    isError: boolean;
    content: Array<Record<string, unknown>>;
    structuredContent: Record<string, unknown>;
  }>;
  takeScreenshot(): Promise<string>;
  readDownload(filename: string): Promise<Uint8Array>;
  evalPage<T = unknown>(script: string): Promise<T>;
  close(): Promise<void>;
}

function editorHtml(generatorId = 4242, slug = 'fixture-gen'): string {
  return `<!doctype html><html><body style="margin:0;padding:16px;background:rgb(255,0,0)">
<div id="previewHost" style="position:relative;display:inline-block">
<iframe id="outputIframeEl" src="https://${PUBLIC_ID}.perchance.org/frame" style="width:320px;height:240px;border:0;padding:0;background:rgb(255,255,255);display:block"></iframe>
</div>
<script>
let model = "animal\\n  otter\\n";
let html = "<p>hello</p>";
let epoch = 1;
window.__saveCalls = 0;
const srcFiles = new Map([["lib/mod.js", new TextEncoder().encode("export const value = 21;\\n")]]);
async function sha256Json(v) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(v)));
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, "0")).join("");
}
window.generatorPublicId = ${JSON.stringify(PUBLIC_ID)};
window.app = { data: { generator: { id: ${generatorId}, name: ${JSON.stringify(slug)} } }, saveGenerator: async () => { window.__saveCalls++; return { ok: true }; } };
window.modelTextEditor = { state: { readOnly: false }, getValue: () => model, setValue: (v) => { model = v; } };
window.outputTemplateEditor = { state: { readOnly: false }, getValue: () => html, setValue: (v) => { html = v; } };
window.srcState = {
  ready: async () => undefined,
  idle: async () => undefined,
  getDraftId: () => "",
  list: () => [...srcFiles.keys()],
  readFile: (p) => srcFiles.get(p),
  writeFile: (p, b) => { srcFiles.set(p, new Uint8Array(b)); },
  deleteFile: (p) => { srcFiles.delete(p); },
  manifestForIframe: () => Object.fromEntries([...srcFiles.entries()].map(([k, v]) => [k, { key: String(v.byteLength) }])),
  hasPending: () => false,
};
window.__editorReady = true;
window.__draftChoiceSettled = true;
window.currentInterfaceMode = "edit";
window.perchanceSaveState = "unsaved";
window.aiAgentActivityState = () => ({ active: false, unknown: false, reason: "" });
window.__aiGeneratorGuard = { blocked: () => false };
window.hardReloadOutputIframe = async () => {
  epoch++;
  const manifest = window.srcState.manifestForIframe();
  const entries = Object.keys(manifest).sort().map(p => [p, manifest[p]?.key || null]);
  const [revision, srcRevision] = await Promise.all([
    sha256Json([window.app.data.generator.name, model, html]),
    sha256Json(entries),
  ]);
  const frame = document.getElementById("outputIframeEl");
  const ack = new Promise((resolve) => {
    const onMsg = (ev) => {
      if (ev.source === frame.contentWindow && ev.data?.type === "perchFixtureReloadAck") {
        window.removeEventListener("message", onMsg);
        resolve();
      }
    };
    window.addEventListener("message", onMsg);
  });
  frame.contentWindow.postMessage({
    type: "perchFixtureReload",
    preamble: window.__aiAgentPreambleJs || null,
    receipt: { revision, srcRevision, epoch, srcHasPending: false, srcChangedDuringRender: false },
  }, "https://${PUBLIC_ID}.perchance.org");
  await ack;
};
window.__fixtureControl = {
  setModel(next) { model = next; },
  addOverlay(show) {
    let ov = document.getElementById("fixtureOverlay");
    if (!show) { ov?.remove(); return; }
    if (!ov) {
      ov = document.createElement("div");
      ov.id = "fixtureOverlay";
      ov.style.cssText = "position:absolute;inset:0;pointer-events:none;background:rgba(0,0,0,0.01);z-index:10;";
      document.getElementById("previewHost").appendChild(ov);
    }
  },
  clipFrame(offscreen) {
    document.getElementById("outputIframeEl").style.marginLeft = offscreen ? "1200px" : "0px";
  },
  swapFrame(sameOrigin) {
    const old = document.getElementById("outputIframeEl");
    const next = document.createElement("iframe");
    next.id = "outputIframeEl";
    next.src = sameOrigin ? "about:blank" : "https://${PUBLIC_ID}.perchance.org/frame";
    next.style.cssText = old.style.cssText;
    old.replaceWith(next);
  },
};
</script></body></html>`;
}

function frameHtml(): string {
  return `<!doctype html><html><body style="margin:0;padding:0;overflow:hidden;background:rgb(10,180,90)">
<script>
const pendingPrefix = "__perchFixture:";
let initialInternal = { renderReceipt: null, agentPreambleRan: false, perchanceErrorString: "" };
if (typeof window.name === "string" && window.name.startsWith(pendingPrefix)) {
  const payload = JSON.parse(window.name.slice(pendingPrefix.length));
  window.name = "";
  initialInternal = { renderReceipt: payload.receipt, agentPreambleRan: false, perchanceErrorString: "" };
  document.__perchanceInternal = initialInternal;
  if (typeof payload.preamble === "string" && payload.preamble) {
    try { (0, eval)(payload.preamble); document.__perchanceInternal.agentPreambleRan = true; }
    catch (e) { document.__perchanceInternal.perchanceErrorString = String(e); }
  }
  window.addEventListener("load", () => {
    setTimeout(() => {
      window.parent.postMessage({ type: "perchFixtureReloadAck" }, "https://perchance.org");
    }, 0);
  }, { once: true });
} else {
  document.__perchanceInternal = initialInternal;
}
window.addEventListener("message", (ev) => {
  const d = ev.data || {};
  if (d.type === "perchFixtureReload") {
    window.name = pendingPrefix + JSON.stringify({ preamble: d.preamble ?? null, receipt: d.receipt });
    location.reload();
    return;
  }
  if (d.command === "evaluateJs") {
    let result = null, error = null;
    try { result = new Function(String(d.js || ""))(); }
    catch (e) { error = e?.message || String(e); }
    ev.source.postMessage({ type: "evaluateJsResponse", callerId: d.callerId, result, error }, ev.origin);
  }
});
</script></body></html>`;
}

function freePort(): Promise<number> {
  return new Promise((resolvePort) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const port = (s.address() as net.AddressInfo).port;
      s.close(() => resolvePort(port));
    });
  });
}

export async function createBrowserFixture(options: { devPixelsPerPx?: string; packagedWorker?: boolean;
  packagePaths?:BrowserPackagePaths;
  failCompletion?: (receipt:unknown)=>boolean;
  dropCompletionAcknowledgement?: (acknowledgement:unknown)=>boolean;
  exhaustCompletionCapacity?: (receipt:unknown)=>number|undefined;
  observeCompletionResponse?: (receipt:unknown,status:number,response:unknown)=>void;
  afterCommittedClaim?: (claim:{workspaceId:string;epoch:number;tabInstanceId:string})=>void|Promise<void>;
  failLeaseRelease?: (release:{workspaceId:string;epoch:number;tabInstanceId:string;gatewayControl:boolean})=>boolean;
  onStorageProof?: () => void;
  nativeSaveFixture?: boolean;
  servePublicFixture?: (request:{method:string;path:string;body:string;hasCredentials:boolean})=>{
    status:number;type:string;body:string;
  } | Promise<{status:number;type:string;body:string}> } = {}): Promise<BrowserFixture> {
  let xpiPath = resolve(options.packagePaths?.xpi??'dist/perch-mcp-firefox.xpi');
  const xpi = await readFile(xpiPath);
  const gatewayOrigin = 'https://capacity.test' as const;
  const bootstrap = 'browser-bootstrap-'.padEnd(64, 'x');
  const recoverySecret = 'browser-recovery-'.padEnd(64, 'y');
  const substitutions={BOOTSTRAP_SECRET:bootstrap,RECOVERY_SECRET:recoverySecret,ISSUER_URL:gatewayOrigin};
  let pairing: { adminCredential: string; executionCredential: string; browserInstallationId: string } | undefined;
  const gatewayHttpTrace: string[] = [];
  // Synthetic Browser fault fixture only. Never expose the completion credential.
  const evidenceExhaustion=new Map<string,Promise<void>>();

  const pkg=options.packagedWorker!==false||options.packagePaths
    ?await readBrowserWorkerPackage(options.packagePaths?.worker??'dist/perch-mcp-cloudflare.zip',substitutions)
    :undefined;
  const logFixture=(bytes:Uint8Array,evidence:unknown)=>console.log(JSON.stringify({fixture:'packaged-firefox-local-fixtures',
    xpiSha256:createHash('sha256').update(bytes).digest('hex'),node:process.version,worker:evidence}));
  if(pkg)logFixture(xpi,pkg.evidence);
  else console.log(JSON.stringify({fixture:'source-worker-diagnostics',node:process.version}));
  const worker = pkg?.script ?? (await build({
    entryPoints: ['apps/gateway/src/index.ts'],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
    external: ['cloudflare:*', 'node:*'],
    conditions: ['workerd', 'worker', 'browser'],
    })).outputFiles[0]!.text;
  const tmp = await mkdtemp(join(tmpdir(), 'perch-ff-browser-'));
  const workerOptions:MiniflareOptions={
    cf: false,
    outboundService: () => { throw new Error('OFFLINE_FIXTURE_NETWORK_DENIED'); },
    modules: true,
    script: worker,
    ...(pkg?.options??{
      compatibilityDate:'2026-07-30',
      compatibilityFlags:['nodejs_compat','global_fetch_strictly_public','enable_request_signal'],
      kvNamespaces:['OAUTH_KV'],
      durableObjects:{REGISTRY:{className:'Registry',useSQLite:true},WORKSPACES:{className:'Workspace',useSQLite:true}},
      bindings:{...substitutions,PROVIDER_WRITES_ENABLED:'false',BINARY_PAYLOADS_ENABLED:'true',...developmentFixtureFlags,
        ...(options.nativeSaveFixture?{NATIVE_ACTIONS_ENABLED:'true'}:{})},
    }),
    ...(options.packagePaths?{durableObjectsPersist:join(tmp,'worker-objects'),kvPersist:join(tmp,'worker-oauth')}:{}),
  };
  const mf=new Miniflare(workerOptions);
  await mf.ready;

  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
    '-keyout', join(tmp, 'key.pem'), '-out', join(tmp, 'cert.pem'),
    '-days', '1', '-subj', '/CN=perchance.org',
    '-addext', `subjectAltName=DNS:perchance.org,DNS:*.perchance.org,DNS:${PUBLIC_ID}.perchance.org,DNS:capacity.test`,
  ], { stdio: 'ignore' });

  const httpsSrv = https.createServer({
    key: await readFile(join(tmp, 'key.pem')),
    cert: await readFile(join(tmp, 'cert.pem')),
  }, async (req, res) => {
    const host = String(req.headers.host ?? '').split(':')[0];
    if (host === 'capacity.test') {
      try {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        const body = chunks.length ? Buffer.concat(chunks) : undefined;
        if(req.method==='POST'&&req.url==='/api/v1/tab/storage-scope')options.onStorageProof?.();
        const completion=req.method==='POST'&&req.url==='/api/v1/tab/completion';
        const completionReceipt=completion?JSON.parse(body?.toString('utf8')??'null') as unknown:undefined;
        if(completion&&options.failCompletion?.(completionReceipt)){
          res.writeHead(503,{'Content-Type':'application/json'});
          res.end(JSON.stringify({code:'GATEWAY_DEGRADED'}));
          return;
        }
        if(options.failLeaseRelease&&req.method==='POST'&&req.url==='/api/v1/tab/release'){
          const {workspaceId,epoch,tabInstanceId}=JSON.parse(body?.toString('utf8')??'{}') as
            {workspaceId:string;epoch:number;tabInstanceId:string};
          if(options.failLeaseRelease({workspaceId,epoch,tabInstanceId,
            gatewayControl:req.headers['x-perch-firefox-control']==='1'})){
            res.writeHead(503,{'Content-Type':'application/json'});
            res.end(JSON.stringify({code:'GATEWAY_DEGRADED'}));
            return;
          }
        }
        const headers: Record<string, string> = {};
        for (const [k, v] of Object.entries(req.headers)) {
          if (v !== undefined && !['host', 'connection', 'content-length', 'transfer-encoding'].includes(k.toLowerCase()))
            headers[k] = Array.isArray(v) ? v.join(', ') : v;
        }
        const occupied=completion?options.exhaustCompletionCapacity?.(completionReceipt):undefined;
        if(occupied!==undefined){
          if(!Number.isSafeInteger(occupied)||occupied<0||occupied>=256*1024)
            throw new Error('Invalid occupied synthetic evidence capacity.');
          const receipt=completionReceipt as Record<string,unknown>;
          const operationId=receipt.operationId;
          if(typeof operationId!=='string')throw new Error('Invalid synthetic completion identity.');
          let fill=evidenceExhaustion.get(operationId);
          if(!fill){
            // Fill the remaining actual 512 KiB allocation. A recovered primary
            // receipt can itself be an accepted observation rather than the
            // canonical terminal result. Account for that independently.
            // Reuse only the captured synthetic original receipt scope.
            fill=(async()=>{
              for(const [character,budget] of [['x',256*1024],['y',256*1024-occupied]] as const){
                const result={operationId,status:'SUCCEEDED',effectState:'VERIFIED',data:''};
                result.data=character.repeat(budget-Buffer.byteLength(JSON.stringify(result)));
                if(Buffer.byteLength(JSON.stringify(result))!==budget)
                  throw new Error('Synthetic evidence body has the wrong size.');
                const seeded=await mf.dispatchFetch(gatewayOrigin+'/api/v1/tab/completion',{
                  method:'POST',headers,body:JSON.stringify({...receipt,phase:'SUCCEEDED',result}),
                });
                const ack=await seeded.json() as {operationId?:string;phase?:string;terminalAccepted?:boolean;observationAccepted?:boolean;receiptDigest?:string};
                if(!seeded.ok||ack.operationId!==operationId||ack.phase!=='SUCCEEDED'||
                  ack.terminalAccepted!==false||ack.observationAccepted!==true||
                  !/^v2:[a-f0-9]{64}$/.test(ack.receiptDigest??''))
                  throw new Error('The packaged Worker did not accept synthetic capacity evidence.');
              }
            })();
            evidenceExhaustion.set(operationId,fill);
          }
          await fill;
        }
        const upstream = await mf.dispatchFetch(gatewayOrigin + (req.url ?? '/'), {
          method: req.method ?? 'GET',
          headers,
          body: req.method === 'GET' || req.method === 'HEAD' ? undefined : body,
        });
        const outBytes = Buffer.from(await upstream.arrayBuffer());
        gatewayHttpTrace.push(`${req.method} ${req.url} -> ${upstream.status}`);
        if (gatewayHttpTrace.length > 25) gatewayHttpTrace.shift();
        if(completion&&options.observeCompletionResponse)
          options.observeCompletionResponse(completionReceipt,upstream.status,JSON.parse(outBytes.toString('utf8')));
        if(completion&&upstream.ok&&options.dropCompletionAcknowledgement?.(JSON.parse(outBytes.toString('utf8')))){
          res.writeHead(503,{'Content-Type':'application/json'});
          res.end(JSON.stringify({code:'GATEWAY_DEGRADED'}));
          return;
        }
        if(options.afterCommittedClaim&&req.method==='POST'&&req.url==='/api/v1/tab/claim'&&upstream.ok){
          const {workspaceId,epoch,tabInstanceId}=JSON.parse(outBytes.toString('utf8')) as
            {workspaceId:string;epoch:number;tabInstanceId:string};
          await options.afterCommittedClaim({workspaceId,epoch,tabInstanceId});
        }
        if (req.method === 'POST' && req.url === '/api/v1/admin/pair' && upstream.status === 200) {
          const parsed = JSON.parse(outBytes.toString('utf8')) as Record<string, unknown>;
          pairing = {
            adminCredential: String(parsed.adminCredential),
            executionCredential: String(parsed.executionCredential),
            browserInstallationId: String(parsed.browserInstallationId),
          };
        }
        const outHeaders: Record<string, string> = {};
        upstream.headers.forEach((v, k) => {
          if (!['transfer-encoding', 'content-encoding', 'connection'].includes(k.toLowerCase())) outHeaders[k] = v;
        });
        if (!res.writableEnded && !res.destroyed) {
          res.writeHead(upstream.status, outHeaders);
          res.end(outBytes);
        }
      } catch (err) {
        if (!res.writableEnded && !res.destroyed) {
          res.writeHead(502, { 'content-type': 'text/plain' });
          res.end(err instanceof Error ? err.message : String(err));
        }
      }
      return;
    }
    if (host === `${PUBLIC_ID}.perchance.org`) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(frameHtml());
      return;
    }
    if (host === 'perchance.org') {
      const pathname = new URL(req.url ?? '/', 'https://perchance.org').pathname;
      if (options.servePublicFixture && (['/fixture-public/get', '/fixture-public/post', '/api/getGeneratorPageData'].includes(pathname) ||
          options.nativeSaveFixture && pathname === '/fixture-native/save')) {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        const reply = await options.servePublicFixture({ method: req.method ?? 'GET', path: pathname,
          body: Buffer.concat(chunks).toString('utf8'), hasCredentials: !!(req.headers.cookie || req.headers.authorization) });
        res.writeHead(reply.status, { 'content-type': reply.type, 'access-control-allow-origin': '*' });
        res.end(reply.body);
        return;
      }
      const fixtures: Record<string, [number, string]> = {
        '/fixture-gen': [4242, 'fixture-gen'],
        '/fixture-gen-2': [4343, 'fixture-gen-2'],
        '/fixture-gen-3': [4444, 'fixture-gen-3'],
      };
      const match = Object.hasOwn(fixtures, pathname) ? fixtures[pathname] : undefined;
      if (match) {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(editorHtml(match[0], match[1]));
        return;
      }
      res.writeHead(404);
      res.end();
      return;
    }
    res.writeHead(403);
    res.end();
  });
  await new Promise<void>((r) => httpsSrv.listen(0, '127.0.0.1', r));
  const tlsPort = (httpsSrv.address() as net.AddressInfo).port;

  const proxy = http.createServer((_req, res) => { res.writeHead(403); res.end(); });
  proxy.on('connect', (req, clientSock, head) => {
    const host = String(req.url ?? '').split(':')[0] ?? '';
    if (host !== 'perchance.org' && !host.endsWith('.perchance.org') && host !== 'capacity.test') {
      clientSock.destroy();
      return;
    }
    const upstream = net.connect(tlsPort, '127.0.0.1', () => {
      clientSock.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) upstream.write(head);
      upstream.pipe(clientSock);
      clientSock.pipe(upstream);
    });
    upstream.on('error', () => clientSock.destroy());
    clientSock.on('error', () => upstream.destroy());
  });
  await new Promise<void>((r) => proxy.listen(0, '127.0.0.1', r));
  const proxyPort = (proxy.address() as net.AddressInfo).port;

  const mPort = await freePort();
  const profile = join(tmp, 'profile');
  const downloadsDir = join(tmp, 'downloads');
  await mkdir(profile);
  await mkdir(downloadsDir);
  const writeProfilePrefs = async (port: number) => {
    const prefs = [
      `user_pref("marionette.port", ${port});`,
      `user_pref("xpinstall.signatures.required", false);`,
      `user_pref("extensions.autoDisableScopes", 0);`,
      `user_pref("network.proxy.type", 1);`,
      `user_pref("network.proxy.http", "127.0.0.1");`,
      `user_pref("network.proxy.http_port", ${proxyPort});`,
      `user_pref("network.trr.mode", 5);`,
      `user_pref("network.captive-portal-service.enabled", false);`,
      `user_pref("network.connectivity-service.enabled", false);`,
      `user_pref("app.update.enabled", false);`,
      `user_pref("app.update.auto", false);`,
      `user_pref("extensions.update.enabled", false);`,
      `user_pref("datareporting.healthreport.uploadEnabled", false);`,
      `user_pref("toolkit.telemetry.enabled", false);`,
      `user_pref("network.proxy.ssl", "127.0.0.1");`,
      `user_pref("network.proxy.ssl_port", ${proxyPort});`,
      `user_pref("network.proxy.no_proxies_on", "");`,
      `user_pref("privacy.reduceTimerPrecision", false);`,
      `user_pref("devtools.console.stdout.content", true);`,
      `user_pref("browser.download.folderList", 2);`,
      `user_pref("browser.download.dir", ${JSON.stringify(downloadsDir)});`,
      `user_pref("browser.download.useDownloadDir", true);`,
      `user_pref("browser.download.alwaysOpenPanel", false);`,
      `user_pref("browser.helperApps.neverAsk.saveToDisk", "application/json");`,
      `user_pref("browser.sessionstore.resume_from_crash", false);`,
      `user_pref("browser.shell.checkDefaultBrowser", false);`,
      `user_pref("toolkit.startup.max_resumed_crashes", -1);`,
    ];
    if (options.devPixelsPerPx) prefs.push(`user_pref("layout.css.devPixelsPerPx", ${JSON.stringify(options.devPixelsPerPx)});`);
    await writeFile(join(profile, 'user.js'), prefs.join('\n'));
  };
  let activeMarionettePort = mPort;

  const ffEnv: Record<string, string | undefined> = { ...process.env, MOZ_REMOTE_ALLOW_SYSTEM_ACCESS: '1' };
  const ffLogs: string[] = [];
  const pushFfLog = (chunk: Buffer) => {
    for (const line of chunk.toString('utf8').split(/\r?\n/)) {
      if (line.trim()) {
        ffLogs.push(line);
        if (ffLogs.length > 80) ffLogs.shift();
      }
    }
  };
  let firefox!: ChildProcess;
  let sock!: net.Socket;
  let sockClosed = false;
  let buf = Buffer.alloc(0);
  let nextId = 0;
  let cmdChain = Promise.resolve<unknown>(undefined);
  const recv = async (label = 'handshake'): Promise<unknown[]> => {
    while (true) {
      const colon = buf.indexOf(':');
      if (colon > 0) {
        const len = Number(buf.slice(0, colon).toString());
        if (buf.length >= colon + 1 + len) {
          const parsed = JSON.parse(buf.slice(colon + 1, colon + 1 + len).toString()) as unknown[];
          buf = buf.slice(colon + 1 + len);
          return parsed;
        }
      }
      if (sockClosed) throw new Error(`Marionette socket closed during ${label}. logs=${JSON.stringify(ffLogs.slice(-8))}`);
      await new Promise((r) => setTimeout(r, 15));
    }
  };
  const marionette = (cmd: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> => {
    const caller = new Error().stack?.split('\n').slice(1, 5).join(' | ') ?? '';
    const run = cmdChain.then(async () => {
      try {
        const id = ++nextId;
        const body = Buffer.from(JSON.stringify([0, id, cmd, params]));
        sock.write(Buffer.from(body.length + ':'));
        sock.write(body);
        const reply = await recv(cmd);
        if (reply[2]) throw new Error(`Marionette ${cmd} failed: ${JSON.stringify(reply[2])}`);
        return (reply[3] ?? {}) as Record<string, unknown>;
      } catch (err) {
        if (err instanceof Error) err.message += ` [caller: ${caller}]`;
        throw err;
      }
    });
    cmdChain = run.catch(() => undefined);
    return run;
  };
  let extHost = '';
  let managerHandle = '';
  const startFirefoxSession = async (restarting = false) => {
    ffLogs.length = 0;
    activeMarionettePort = restarting ? await freePort() : mPort;
    await writeProfilePrefs(activeMarionettePort);
    buf = Buffer.alloc(0);
    sockClosed = false;
    nextId = 0;
    cmdChain = Promise.resolve(undefined);
    firefox = spawn(
      'firefox-devedition',
      ['--headless', '--no-remote', '--profile', profile, '--marionette'],
      { env: ffEnv, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    firefox.stdout?.on('data', pushFfLog);
    firefox.stderr?.on('data', pushFfLog);
    let launchError:Error|undefined;
    firefox.once('error',error=>{launchError=error;});
    firefox.once('exit', (code, signal) => { ffLogs.push(`FF_EXIT code=${code} signal=${signal}`); });
    sock = await (async () => {
      for (let i = 0; i < 60; i++) {
        if(launchError)throw launchError;
        if(firefox.exitCode!==null||firefox.signalCode!==null)
          throw new Error(`Firefox exited before Marionette was ready (code=${firefox.exitCode}, signal=${firefox.signalCode}).`);
        try {
          const s = net.connect(activeMarionettePort, '127.0.0.1');
          await new Promise<void>((res, rej) => { s.once('connect', res); s.once('error', rej); });
          return s;
        } catch {
          await new Promise((r) => setTimeout(r, 150));
        }
      }
      throw new Error('Firefox Marionette did not become ready.');
    })();
    sock.once('close', () => { sockClosed = true; });
    sock.once('error', () => { sockClosed = true; });
    sock.on('data', (chunk) => { buf = Buffer.concat([buf, chunk]); });
    await recv();
    await marionette('WebDriver:NewSession', { acceptInsecureCerts: true });
    await marionette('Addon:Install', { path: xpiPath, temporary: true });
    await marionette('Marionette:SetContext', { value: 'chrome' });
    extHost = String((await marionette('WebDriver:ExecuteScript', {
      script: `return WebExtensionPolicy.getByID("perch-mcp@neb963.local").mozExtensionHostname;`,
    })).value);
    await marionette('WebDriver:ExecuteScript', {
      script: `gBrowser.selectedTab = gBrowser.addTrustedTab("moz-extension://${extHost}/manager.html", { inBackground: false });`,
    });
    await new Promise((r) => setTimeout(r, 300));
    await marionette('Marionette:SetContext', { value: 'content' });
    const handles = (await marionette('WebDriver:GetWindowHandles')).value as unknown[] ??
      Object.values(await marionette('WebDriver:GetWindowHandles')).flat() as string[];
    const allHandles = Array.isArray(handles) ? handles : [];
    managerHandle = String(allHandles.at(-1));
    if (!managerHandle || managerHandle === 'undefined') {
      const raw = await marionette('WebDriver:GetWindowHandle');
      managerHandle = String(raw.value);
    }
    await marionette('WebDriver:SwitchToWindow', { handle: managerHandle });
  };

  const clickById = async (elementId: string) => {
    const el = await marionette('WebDriver:FindElement', { using: 'id', value: elementId });
    const ref = String(Object.values((el as { value?: Record<string, string> }).value ?? el)[0]);
    await marionette('WebDriver:ElementClick', { id: ref });
  };
  const adminRequest = async (method: 'GET' | 'POST' | 'PATCH', path: string, body?: unknown) => {
    if (!pairing) throw new Error('Extension must complete UI pairing first.');
    const headers: Record<string, string> = { Authorization: `Bearer ${pairing.adminCredential}` };
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      if (method === 'POST') headers['Idempotency-Key'] = randomUUID();
    }
    const resp = await mf.dispatchFetch(gatewayOrigin + path, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const parsed = (await resp.json()) as Record<string, unknown>;
    if (resp.status < 200 || resp.status >= 300) throw new Error(`Admin ${method} ${path} (${resp.status}): ${JSON.stringify(parsed)}`);
    return parsed;
  };

  const issueOAuthToken = async (connectorId: string) => {
    const endpoint = `${gatewayOrigin}/mcp/${connectorId}`;
    const regResp = await mf.dispatchFetch(gatewayOrigin + '/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_name: 'Firefox Browser E2E Client',
        redirect_uris: ['https://client.test/callback'],
        token_endpoint_auth_method: 'none',
      }),
    });
    if (regResp.status !== 201) throw new Error(`Register failed: ${regResp.status}`);
    const client = (await regResp.json()) as { client_id: string };
    const verifier = 'firefox-e2e-verifier-'.padEnd(64, 'v');
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    const params = new URLSearchParams({
      client_id: client.client_id,
      redirect_uri: 'https://client.test/callback',
      response_type: 'code',
      scope: 'mcp',
      state: 'firefox-e2e',
      code_challenge: challenge,
      code_challenge_method: 'S256',
      resource: endpoint,
    });
    const authResp = await mf.dispatchFetch(gatewayOrigin + '/authorize?' + params);
    if (authResp.status !== 200) throw new Error(`Authorize failed: ${authResp.status}`);
    const html = await authResp.text();
    const approvalId = /name="id" value="([^"]+)"/.exec(html)?.[1];
    const handle = /name="handle" value="([^"]+)"/.exec(html)?.[1];
    if (!approvalId || !handle) throw new Error('Missing authorize form fields');
    const approvals = (await adminRequest('GET', '/api/v1/admin/approvals')).items as Record<string, unknown>[];
    const approval = approvals.find((a) => a.id === approvalId);
    if (!approval) throw new Error('Approval request not found in Registry');
    await adminRequest('POST', `/api/v1/admin/approvals/${approvalId}/decision`, {
      expectedRevision: approval.revision,
      digest: approval.digest,
      decision: 'approve',
    });
    const completion = await mf.dispatchFetch(gatewayOrigin + '/authorize/complete', {
      method: 'POST',
      redirect: 'manual',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: gatewayOrigin },
      body: new URLSearchParams({ id: approvalId, handle }),
    });
    if (completion.status !== 302) throw new Error(`Authorize complete failed: ${completion.status}`);
    const callback = new URL(completion.headers.get('location')!);
    const exchange = await mf.dispatchFetch(gatewayOrigin + '/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: client.client_id,
        redirect_uri: 'https://client.test/callback',
        code: callback.searchParams.get('code')!,
        code_verifier: verifier,
        resource: endpoint,
      }),
    });
    if (exchange.status !== 200) throw new Error(`Token exchange failed: ${exchange.status}`);
    const tokenJson = (await exchange.json()) as { access_token: string };
    const grants = (await adminRequest('GET', '/api/v1/admin/grants')).items as Record<string, unknown>[];
    const grant = grants.find((g) => g.agentId === connectorId && g.state === 'active');
    return { accessToken: tokenJson.access_token, grantId: String(grant?.id ?? '') };
  };

  const getDebugDump = async () => {
    const prev = String((await marionette('WebDriver:GetWindowHandle')).value);
    await marionette('WebDriver:SwitchToWindow', { handle: managerHandle });
    await marionette('WebDriver:ExecuteScript', { script: 'for (const d of document.querySelectorAll("details")) d.open = true;' });
    await clickById('debug-save');
    await new Promise((r) => setTimeout(r, 200));
    const text = String((await marionette('WebDriver:ExecuteScript', { script: 'return document.getElementById("debug-output").textContent;' })).value);
    await marionette('WebDriver:SwitchToWindow', { handle: prev });
    return text;
  };
  const fixture:BrowserFixture = {
    mf,
    bootstrap,
    recoverySecret,
    get extHost(){return extHost;},
    gatewayOrigin,
    editorUrl: 'https://perchance.org/fixture-gen#edit',
    getPairing: () => pairing,
    marionette,
    async setContext(context) { await marionette('Marionette:SetContext', { value: context }); },
    getDebugDump,
    async readDownload(filename) {
      if (!/^[a-zA-Z0-9._-]{1,120}$/.test(filename) || filename === '.' || filename === '..') {
        throw new Error('Invalid fixture download name.');
      }
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline) {
        try {
          const bytes = await readFile(join(downloadsDir, filename));
          if (bytes.length > 0) return bytes;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      throw new Error('Firefox did not write the expected download ' + filename);
    },
    async getExtensionMeta() {
      await marionette('Marionette:SetContext', { value: 'chrome' });
      try {
        const res = await marionette('WebDriver:ExecuteScript', {
          script: `const p = WebExtensionPolicy.getByID("perch-mcp@neb963.local");
            return { id: String(p.id), version: String(p.extension.version), permissions: [...p.permissions], active: Boolean(p.active) };`,
        });
        return res.value as { id: string; version: string; permissions: string[]; active: boolean };
      } finally {
        await marionette('Marionette:SetContext', { value: 'content' });
      }
    },
    async openManager() {
      await marionette('Marionette:SetContext', { value: 'content' });
      await marionette('WebDriver:SwitchToWindow', { handle: managerHandle });
    },
    async replacePackages(paths,afterStop) {
      if(!options.packagePaths)throw new Error('Package replacement requires the retained-profile fixture.');
      const nextXpi=resolve(paths.xpi);
      const nextBytes=await readFile(nextXpi);
      const next=await readBrowserWorkerPackage(paths.worker,substitutions);
      await fixture.restartBrowser(async()=>{
        await mf.setOptions({...workerOptions,...next.options,script:next.script});
        await mf.ready;
        xpiPath=nextXpi;
        logFixture(nextBytes,next.evidence);
        await afterStop?.();
      });
    },
    async restartBrowser(afterStop) {
      const oldFirefox = firefox;
      const exited = new Promise<void>((resolveExit) => {
        if (oldFirefox.exitCode !== null) { resolveExit(); return; }
        oldFirefox.once('exit', () => resolveExit());
      });
      const quitTimer = setTimeout(() => undefined, 0);
      clearTimeout(quitTimer);
      await Promise.race([
        marionette('Marionette:Quit', { flags: ['eForceQuit'] }).catch(() => undefined),
        new Promise<void>((r) => setTimeout(r, 3000)),
      ]);
      sockClosed = true;
      try { sock.end(); sock.destroy(); } catch { /* ignore */ }
      let killTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          exited,
          new Promise<void>((r) => {
            killTimer = setTimeout(() => { try { oldFirefox.kill('SIGKILL'); } catch { /* ignore */ } r(); }, 5000);
          }),
        ]);
      } finally {
        if (killTimer !== undefined) clearTimeout(killTimer);
      }
      await new Promise((r) => setTimeout(r, 150));
      await afterStop?.();
      await startFirefoxSession(true);
    },
    async getBrowserConsoleErrors() {
      await marionette('Marionette:SetContext', { value: 'chrome' });
      try {
        const res = await marionette('WebDriver:ExecuteScript', {
          script: `return Services.console.getMessageArray().slice(-30).map(m => String(m.message || m));`,
        });
        const msgs = Array.isArray(res.value) ? (res.value as unknown[]).map(String) : [String(res.value)];
        return [...ffLogs, ...msgs];
      } finally {
        await marionette('Marionette:SetContext', { value: 'content' });
      }
    },
    async activateInManager() {
      await marionette('WebDriver:SwitchToWindow', { handle: managerHandle });
      const initialState = String((await marionette('WebDriver:ExecuteScript', {
        script: 'return document.getElementById("state").textContent;',
      })).value);
      for (const id of ['ack-legacy', 'ack-effects', 'ack-fresh']) await clickById(id);
      await clickById('activate');
      for (let i = 0; i < 30; i++) {
        const s = String((await marionette('WebDriver:ExecuteScript', { script: 'return document.getElementById("state").textContent;' })).value);
        if (s.startsWith('Active')) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      const activeState = String((await marionette('WebDriver:ExecuteScript', { script: 'return document.getElementById("state").textContent;' })).value);
      await marionette('WebDriver:ExecuteScript', {
        script: 'for (const d of document.querySelectorAll("details")) d.open = true;',
      });
      await clickById('debug-save');
      await clickById('recovery-inspect');
      for (let i = 0; i < 30; i++) {
        const ready = Boolean((await marionette('WebDriver:ExecuteScript', {
          script: 'return Boolean(document.getElementById("debug-output").textContent && (document.getElementById("recovery-details").textContent || document.getElementById("recovery-error").textContent));',
        })).value);
        if (ready) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      const debugText = String((await marionette('WebDriver:ExecuteScript', { script: 'return document.getElementById("debug-output").textContent;' })).value);
      const recoveryText = String((await marionette('WebDriver:ExecuteScript', { script: 'return document.getElementById("recovery-details").textContent;' })).value);
      return { initialState, activeState, debugText, recoveryText };
    },
    async approvePairingInManager() {
      await marionette('WebDriver:SwitchToWindow', { handle: managerHandle });
      await clickById('pairing-refresh');
      for (let i = 0; i < 30; i++) {
        const disabled = Boolean((await marionette('WebDriver:ExecuteScript', { script: 'return document.getElementById("pairing-approve").disabled;' })).value);
        if (!disabled) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      await clickById('pairing-approve');
      for (let i = 0; i < 30; i++) {
        const txt = String((await marionette('WebDriver:ExecuteScript', { script: 'return document.getElementById("pairing-details").textContent;' })).value);
        if (txt.includes('Approved: YES')) return txt;
        await new Promise((r) => setTimeout(r, 100));
      }
      throw new Error('Pairing approval did not converge in manager.html');
    },
    async openEditor(url = 'https://perchance.org/fixture-gen#edit') {
      const winHandles = ((await marionette('WebDriver:GetWindowHandles')).value as unknown[] ??
        Object.values(await marionette('WebDriver:GetWindowHandles')).flat()).map(String);
      const editorTab = winHandles.find((h) => h !== managerHandle) ?? winHandles[0]!;
      await marionette('WebDriver:SwitchToWindow', { handle: editorTab });
      const currentUrl = String((await marionette('WebDriver:GetCurrentURL')).value ?? '');
      if (currentUrl === url) await marionette('WebDriver:Refresh');
      else await marionette('WebDriver:Navigate', { url });
      for (let i = 0; i < 40; i++) {
        const ready = Boolean((await marionette('WebDriver:ExecuteScript', {
          script: 'return Boolean(window.hardReloadOutputIframe && document.querySelector("[data-perch-mcp-operator]"));',
        })).value);
        if (ready) return;
        await new Promise((r) => setTimeout(r, 100));
      }
      throw new Error('Editor or extension console did not mount');
    },
    async clickLauncherAndPair(secret = bootstrap) {
      const dims = (await marionette('WebDriver:ExecuteScript', { script: 'return { w: window.innerWidth, h: window.innerHeight };' })).value as { w: number; h: number };
      await marionette('WebDriver:PerformActions', {
        actions: [{
          type: 'pointer', id: 'mouse', parameters: { pointerType: 'mouse' },
          actions: [
            { type: 'pointerMove', duration: 0, origin: 'viewport', x: Math.round(dims.w - 40), y: Math.round(dims.h - 28) },
            { type: 'pointerDown', button: 0 }, { type: 'pointerUp', button: 0 },
          ],
        }],
      });
      await new Promise((r) => setTimeout(r, 350));
      const keys = (arr: string[]) => ({ actions: [{ type: 'key', id: 'kbd', actions: arr.flatMap((k) => [{ type: 'keyDown', value: k }, { type: 'keyUp', value: k }]) }] });
      for (let i = 0; i < 7; i++) await marionette('WebDriver:PerformActions', keys(['\uE004']));
      await marionette('WebDriver:PerformActions', keys([...gatewayOrigin]));
      await marionette('WebDriver:PerformActions', keys(['\uE004', '\uE004', '\uE007']));
      for (let i = 0; i < 30; i++) {
        try {
          const text = String((await marionette('WebDriver:GetAlertText')).value);
          await marionette('WebDriver:SendAlertText', { text: secret });
          await marionette('WebDriver:AcceptAlert');
          for (let j = 0; j < 40; j++) {
            if (pairing) return text;
            await new Promise((r) => setTimeout(r, 100));
          }
          throw new Error('Gateway pairing HTTP call did not complete');
        } catch (err) {
          if (err instanceof Error && err.message.includes('did not complete')) throw err;
          await new Promise((r) => setTimeout(r, 100));
        }
      }
      throw new Error('Pairing secret prompt did not appear');
    },
    async waitForConnected(timeoutMs = 15000, workspaceId?: string, minEpoch = 1) {
      const start = Date.now();
      let lastWs: Record<string, unknown> | undefined;
      while (Date.now() - start < timeoutMs) {
        const list = await adminRequest('GET', '/api/v1/admin/workspaces');
        const items = list.items as Record<string, unknown>[];
        const ws = workspaceId ? items.find((item) => item.id === workspaceId) : items[0];
        lastWs = ws;
        if (ws && ws.freshness === true && ws.readinessReason === 'HEARTBEAT_NOT_SOURCE_PROOF' && Number(ws.epoch ?? 0) >= minEpoch) {
          return {
            workspaceId: String(ws.id),
            fresh: true,
            epoch: Number(ws.epoch ?? 0),
            capabilities: ws.capabilities as Record<string, unknown>,
          };
        }
        await new Promise((r) => setTimeout(r, 150));
      }
      const dump = await getDebugDump().catch((e) => `dump-error:${e}`);
      const errs = await marionette('Marionette:SetContext', { value: 'chrome' })
        .then(() => marionette('WebDriver:ExecuteScript', { script: 'return Services.console.getMessageArray().slice(-20).map(m => String(m.message || m));' }))
        .then((r) => JSON.stringify(r.value))
        .catch(() => '[]')
        .finally(() => marionette('Marionette:SetContext', { value: 'content' }).catch(() => undefined));
      throw new Error('Timed out waiting for live Firefox XPI heartbeat connection: ' + JSON.stringify(lastWs) + ' debug=' + dump + ' http=' + JSON.stringify(gatewayHttpTrace) + ' console=' + errs);
    },
    adminRequest,
    async setupDevelopmentAssignment(permissions = DEVELOPMENT_PERMISSIONS, identity = { generatorId: '4242', slug: 'fixture-gen' }) {
      if (!pairing) throw new Error('Not paired');
      const state = await adminRequest('GET', '/api/v1/admin/state');
      const connector = await adminRequest('POST', '/api/v1/admin/connectors', {
        expectedRevision: state.revision,
        label: `Firefox E2E Connector ${identity.slug}`,
        permissionCeiling: [...permissions],
      });
      const workspace = await adminRequest('POST', '/api/v1/admin/workspaces', {
        label: `Firefox Fixture Workspace ${identity.slug}`,
        contractVersion: 2,
        connectorId: connector.id,
        expectedConnectorRevision: connector.revision,
        permissions: [...permissions],
      });
      const binding = {
        generatorId: identity.generatorId,
        slug: identity.slug,
        draftId: '',
        browserInstallationId: pairing.browserInstallationId,
      };
      const proofResp = await mf.dispatchFetch(gatewayOrigin + '/api/v1/tab/rebind-proof', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${pairing.executionCredential}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          workspaceId: workspace.id,
          expectedRevision: workspace.revision,
          binding,
          tabInstanceId: 'firefox-browser-tab',
          adapterVersion: '2',
        }),
      });
      const proofJson = (await proofResp.json()) as { proof: string };
      const bound = await adminRequest('POST', `/api/v1/admin/workspaces/${workspace.id}/rebind`, {
        expectedRevision: workspace.revision,
        expectedConnectorRevision: connector.revision,
        binding,
        bindingProof: proofJson.proof,
      });
      const target = encodeTarget({
        workspaceId: String(bound.id),
        assignmentGeneration: Number(bound.assignmentGeneration),
        bindingGeneration: Number(bound.bindingGeneration),
      });
      const issued = await issueOAuthToken(String(connector.id));
      return {
        connectorId: String(connector.id),
        workspaceId: String(workspace.id),
        target,
        accessToken: issued.accessToken,
        grantId: issued.grantId,
      };
    },
    async mcpCall(connectorId, accessToken, tool, args) {
      const callArgs = tool === 'workspace_status' || tool === 'cancel_operation'
        ? args : { waitMs: 10_000, ...args };
      const resp = await mf.dispatchFetch(`${gatewayOrigin}/mcp/${connectorId}`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          'MCP-Protocol-Version': '2025-11-25',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: randomUUID(),
          method: 'tools/call',
          params: { name: tool, arguments: callArgs },
        }),
      });
      if (resp.status !== 200) throw new Error(`MCP ${tool} HTTP ${resp.status}: ${await resp.text()}`);
      const json = (await resp.json()) as {
        result: {
          isError: boolean;
          content: Array<Record<string, unknown>>;
          structuredContent: Record<string, unknown>;
        };
      };
      return json.result;
    },
    async takeScreenshot() {
      return String((await marionette('WebDriver:TakeScreenshot', { full: false })).value);
    },
    async evalPage<T>(script: string) {
      return (await marionette('WebDriver:ExecuteScript', { script })).value as T;
    },
    async close() {
      sockClosed = true;
      try { sock.destroy(); } catch { /* ignore */ }
      firefox?.kill('SIGKILL');
      proxy.closeAllConnections?.();
      proxy.close();
      httpsSrv.closeAllConnections?.();
      httpsSrv.close();
      await mf.dispose();
      await rm(tmp, { recursive: true, force: true });
    },
  };
  try{await startFirefoxSession();}
  catch(error){
    await fixture.close().catch(()=>undefined);
    throw error;
  }
  return fixture;
}
