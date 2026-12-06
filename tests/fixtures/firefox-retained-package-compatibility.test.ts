import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { createBrowserFixture } from '../browser/firefox-harness.js';

const digest=(bytes:Uint8Array)=>createHash('sha256').update(bytes).digest('hex');
const operationKey=()=>`k2.${Date.now()}.${randomUUID()}`;

test('REM-R22 both mixed packaged directions preserve the original Firefox profile, Gateway records and Operation key',
  {timeout:300_000},async t=>{
    const baseline=process.env.PERCH_RETAINED_BASELINE_DIR;
    assert.ok(baseline,'Set PERCH_RETAINED_BASELINE_DIR to the verified original artifact directory.');
    const bridge=process.env.PERCH_RETAINED_BRIDGE_DIR;
    assert.ok(bridge,'Set PERCH_RETAINED_BRIDGE_DIR to the earliest compatible background Gateway artifact directory.');
    const candidate=process.env.PERCH_RETAINED_CANDIDATE_DIR??'dist';
    const paths=(dir:string)=>({xpi:join(dir,'perch-mcp-firefox.xpi'),worker:join(dir,'perch-mcp-cloudflare.zip')});
    const old=paths(baseline),compatible=paths(bridge),current=paths(candidate);
    const files=[old.xpi,old.worker,compatible.xpi,compatible.worker,current.xpi,current.worker];
    const fingerprint=async()=>new Map(await Promise.all(files.map(async path=>[path,digest(await readFile(path))] as const)));
    const archives=await fingerprint();
    assert.equal(archives.get(old.xpi),process.env.PERCH_RETAINED_BASELINE_XPI_SHA256);
    assert.equal(archives.get(old.worker),process.env.PERCH_RETAINED_BASELINE_WORKER_SHA256);
    assert.equal(archives.get(compatible.xpi),process.env.PERCH_RETAINED_BRIDGE_XPI_SHA256);
    assert.equal(archives.get(compatible.worker),process.env.PERCH_RETAINED_BRIDGE_WORKER_SHA256);
    assert.notEqual(archives.get(old.xpi),archives.get(current.xpi));
    assert.notEqual(archives.get(compatible.worker),archives.get(current.worker));

    const fixture=await build({stdin:{contents:`
      import { FirefoxIndexedDbStore } from './apps/extension/src/indexeddb-store.js';
      import { digest } from './apps/extension/src/native-types.js';
      const store=new FirefoxIndexedDbStore(indexedDB);
      export async function inspect(id){
        const records=[];
        for(const key of (await store.list()).sort()){
          if(!key.endsWith(':operation:'+id))continue;
          const row=await store.get(key);
          if(row?.operationId===id) records.push({key,digest:row.digest,phase:row.phase??row.terminal?.phase,
            sha256:await digest(JSON.stringify(row))});
        }
        return {installation:await store.get('perch:installation-id'),records};
      }
    `,resolveDir:process.cwd(),sourcefile:'retained-package-journal.ts'},
    bundle:true,write:false,format:'iife',globalName:'perchRetainedPackageFixture',target:'firefox153'});
    const inspectScript=fixture.outputFiles[0]!.text;
    for(const [name,initial,versions] of [
      ['original Firefox package and current Worker',old,{xpi:old.xpi,worker:current.worker}],
      ['current Firefox package and compatible earlier Worker',compatible,{xpi:current.xpi,worker:compatible.worker}],
    ] as const)await t.test(name,async()=>{
      const h=await createBrowserFixture({packagePaths:initial});
      try{
        await h.activateInManager();
        await h.openEditor();
        await h.clickLauncherAndPair();
        await h.approvePairingInManager();
        const dev=await h.setupDevelopmentAssignment();
        await h.openEditor();
        const call=async(tool:string,args:Record<string,unknown>)=>h.mcpCall(dev.connectorId,dev.accessToken,tool,{target:dev.target,...args});
        const finish=async(tool:string,args:Record<string,unknown>)=>{
          let reply=await call(tool,args);
          const id=reply.structuredContent.operationId;
          for(let attempt=0;attempt<7&&['ADMITTED','DISPATCHED','RUNNING'].includes(String(reply.structuredContent.phase));attempt++){
            assert.equal(typeof id,'string');
            reply=await call('operation_status',{operationKey:args.operationKey,waitMs:5_000});
            assert.equal(reply.structuredContent.operationId,id);
          }
          assert.equal(reply.isError,false,JSON.stringify(reply.structuredContent));
          assert.equal(reply.structuredContent.phase,'SUCCEEDED',JSON.stringify(reply.structuredContent));
          return reply.structuredContent;
        };
        const inspect=async(id:string)=>{
          await h.openManager();
          return h.evalPage<{installation:string;records:{key:string;digest:string;phase?:string;sha256:string}[]}>(
            inspectScript+`\nreturn perchRetainedPackageFixture.inspect(${JSON.stringify(id)});`);
        };
        const installedPackage=async()=>{
          await h.setContext('chrome');
          try{
            const response=await h.marionette('WebDriver:ExecuteScript',{script:`
              const {AddonManager}=ChromeUtils.importESModule('resource://gre/modules/AddonManager.sys.mjs');
              return AddonManager.getAddonByID('perch-mcp@neb963.local').then(addon=>addon.getResourceURI('manifest.json').spec);`});
            const path=/^jar:(file:.+)!\/manifest\.json$/.exec(String(response.value));
            assert.ok(path,'The active extension must be loaded from an XPI.');
            return digest(await readFile(fileURLToPath(path[1]!)));
          }finally{await h.setContext('content');}
        };
        const lease=await h.waitForConnected(20_000,dev.workspaceId);
        const currentHandle=async()=>String((await h.marionette('WebDriver:GetWindowHandle')).value);
        const editorHandle=await currentHandle();
        const recoveryPath=`/api/v1/admin/workspaces/${dev.workspaceId}/recovery`;
        const observeLease=async()=>{
          const row=await h.adminRequest('GET',recoveryPath);
          assert.ok(Object.hasOwn(row,'activeLease'));
          return row.activeLease as {epoch:number;expiresAt:number}|null;
        };
        const prior=await h.getExtensionMeta();
        assert.equal(await installedPackage(),archives.get(initial.xpi));
        const content='Original Firefox fixture bytes with U+00E9 é and U+03BB λ.';
        const path='scratch/original-retained.txt';
        const write={operationKey:operationKey(),files:[{path,content,encoding:'utf8',ifAbsent:true}]};
        const receipt=await finish('write',write);
        const id=String(receipt.operationId);
        assert.match(id,/^[a-f0-9-]{36}$/);
        const original=await inspect(id);
        assert.match(original.installation,/^[a-f0-9-]{36}$/);
        assert.equal(original.records.length,1);
        assert.match(original.records[0]!.digest,/^[a-f0-9]{64}$/);

        const live=await observeLease();
        assert.ok(live);
        assert.equal(live.epoch,lease.epoch);
        assert.ok(live.expiresAt>Date.now()+10_000);
        await h.marionette('WebDriver:SwitchToWindow',{handle:editorHandle});
        await h.marionette('WebDriver:Navigate',{url:'about:blank'});
        const deadline=performance.now()+8_000;
        let retainedLease=await observeLease();
        while(retainedLease!==null&&performance.now()<deadline){
          await new Promise(resolve=>setTimeout(resolve,100));
          retainedLease=await observeLease();
        }
        assert.equal(retainedLease,null,'The original lease must release before the package swap.');
        await h.replacePackages(versions);
        const active=await h.getExtensionMeta();
        assert.equal(active.id,prior.id);
        assert.equal(await installedPackage(),archives.get(versions.xpi));
        assert.deepEqual(await inspect(id),original);
        await h.openEditor();
        await h.waitForConnected(45_000,dev.workspaceId,lease.epoch+1);
        const replay=await finish('write',write);
        assert.equal(replay.operationId,id);
        assert.deepEqual(replay.data,receipt.data);
        const loaded=await finish('read',{operationKey:operationKey(),files:[{path}]});
        const envelope=loaded.data as {data?:{files?:{content?:string}[]};files?:{content?:string}[]};
        assert.equal((envelope.data??envelope).files?.[0]?.content,content);
        assert.deepEqual(await inspect(id),original);
        assert.deepEqual(await fingerprint(),archives);
      }finally{await h.close();}
    });
  });
