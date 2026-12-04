import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { build } from 'esbuild';
import { createBrowserFixture } from './firefox-harness.js';

const digest=(bytes:string|Uint8Array)=>createHash('sha256').update(bytes).digest('hex');

test('REM-R34 Firefox Setup downloads the verified Binding retention report and preserves both chunks',
  {timeout:60_000},async()=>{
    const h=await createBrowserFixture({packagedWorker:true});
    try{
      await h.openManager();
      const seed=await build({stdin:{contents:`
        import { FirefoxIndexedDbStore } from './apps/extension/src/indexeddb-store.js';
        import { BoundObjectStore } from './apps/extension/src/binding-storage.js';
        const store=new FirefoxIndexedDbStore(indexedDB);
        export async function put(){
          let installation=await store.get('perch:installation-id');
          if(!installation){installation=crypto.randomUUID();await store.set('perch:installation-id',installation);}
          const bindingPrefix='perch:binding-v2:'+installation+':retention-fixture:1:1:'+'a'.repeat(64);
          const epochPrefix=bindingPrefix+':epoch:1';
          const objects=new BoundObjectStore(store,{bindingPrefix,epochPrefix,epoch:1,readOnly:false,assertCurrent:()=>undefined},64*1024*1024);
          await objects.put('local',new TextEncoder().encode(JSON.stringify({version:1,files:{'scratch/fixture':'Kg=='},lastHash:'',generation:1})));
          const orphan=epochPrefix+':chunk:' + ${JSON.stringify(digest(Uint8Array.of(43)))} + ':1';
          await store.set(orphan,'Kw==');
          return {epochPrefix,orphan,referenced:epochPrefix+':chunk:' + ${JSON.stringify(digest(Uint8Array.of(42)))} + ':1'};
        }
        export async function read(keys){return Promise.all(keys.map(key=>store.get(key)));}
      `,resolveDir:process.cwd(),sourcefile:'retention-report-seed.ts'},
      bundle:true,write:false,format:'iife',globalName:'perchRetentionFixture',target:'firefox153'});
      const script=seed.outputFiles[0]!.text;
      const keys=await h.evalPage<{epochPrefix:string;orphan:string;referenced:string}>(script+'\nreturn perchRetentionFixture.put();');
      const scopeId=digest(keys.epochPrefix);
      const click=async(value:string)=>{
        const result=await h.marionette('WebDriver:FindElement',{using:'id',value});
        const element=(result.value??result) as Record<string,string>;
        await h.marionette('WebDriver:ElementClick',{id:element['element-6066-11e4-a52e-4f735466cecf']});
      };
      await click('recovery-heading');
      await click('recovery-inspect');
      const deadline=Date.now()+5_000;
      let found=false;
      while(Date.now()<deadline&&!found){
        found=await h.evalPage<boolean>(`return [...document.getElementById('recovery-scope').options]
          .some(option=>option.value===${JSON.stringify(scopeId)});`);
        if(!found)await new Promise(resolve=>setTimeout(resolve,100));
      }
      assert.equal(found,true);
      await h.evalPage(`const element=document.getElementById('recovery-scope');
        element.value=${JSON.stringify(scopeId)}; element.dispatchEvent(new Event('change',{bubbles:true}));`);
      await click('recovery-reachability');
      const download=await h.readDownload(`perch-binding-reachability-${scopeId.slice(0,16)}.json`);
      const report=JSON.parse(new TextDecoder().decode(download));
      assert.equal(report.scopeId,scopeId);
      assert.equal(report.status,'VERIFIED');
      assert.equal(report.observedEpoch,1);
      assert.deepEqual(report.proposedOrphanRemoval,[keys.orphan]);
      assert.ok(report.references.some((row:{record:string;chunks:string[]})=>
        row.record===keys.epochPrefix+':root:local'&&row.chunks.includes(keys.referenced)));
      assert.ok(!JSON.stringify(report).includes('Kw=='));
      const status=await h.evalPage<string>('return document.getElementById("recovery-error").textContent;');
      assert.equal(status.match(/SHA-256: ([a-f0-9]{64})$/)?.[1],digest(download));
      await h.restartBrowser();
      await h.openManager();
      assert.deepEqual(await h.evalPage(script+`\nreturn perchRetentionFixture.read(${JSON.stringify([keys.orphan,keys.referenced])});`),
        ['Kw==','Kg==']);
    }finally{await h.close();}
  });
