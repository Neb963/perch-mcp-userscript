import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import test from 'node:test';
import {createBrowserFixture} from './firefox-harness.js';

test('REM-R49 packaged Firefox carries bounded startup, read and write frames through the privileged Worker Port',
  {timeout:140_000},async()=>{
    const h=await createBrowserFixture({packagedWorker:true});
    try{
      assert.match((await h.activateInManager()).activeState,/^Active/);
      await h.openEditor();
      await h.clickLauncherAndPair();
      await h.approvePairingInManager();
      const dev=await h.setupDevelopmentAssignment();
      await h.openEditor();
      await h.waitForConnected(15_000,dev.workspaceId);
      const run=async(args:Record<string,unknown>)=>{
        const operationKey=`k2.${Date.now()}.${randomUUID()}`;
        let reply=await h.mcpCall(dev.connectorId,dev.accessToken,'execute_js',{
          target:dev.target,operationKey,timeoutMs:45_000,...args,
        });
        const operationId=reply.structuredContent.operationId;
        assert.ok(typeof operationId==='string',JSON.stringify(reply));
        for(let attempt=0;attempt<5&&['ADMITTED','DISPATCHED','RUNNING'].includes(String(reply.structuredContent.phase));attempt++){
          reply=await h.mcpCall(dev.connectorId,dev.accessToken,'operation_status',{
            target:dev.target,operationKey,waitMs:5000,
          });
          assert.equal(reply.structuredContent.operationId,operationId);
        }
        return reply.structuredContent;
      };
      const size=512*1024;
      await h.evalPage(`const b=new Uint8Array(${size});
        for(let i=0;i<b.length;i++)b[i]=i%251;
        window.srcState.writeFile('frame-fixture.bin',b);`);
      const read='src/frame-fixture.bin',write='scratch/frame-copy.bin';
      const source=`const b=await fs.readFile(${JSON.stringify(read)});
        await fs.writeFile(${JSON.stringify(write)},b);return b.length;`;
      const access={read:[read],write:[write],maxReads:1,maxWrites:1};
      const insufficient=await run({js:source,access:{...access,maxBytes:size-1}});
      assert.equal(insufficient.phase,'REJECTED',JSON.stringify(insufficient));
      assert.equal(insufficient.effectState,'NONE');
      assert.equal((insufficient.data as {error:{code:string}}).error.code,'LIMIT_EXCEEDED');
      const exact=await run({js:source,access:{...access,maxBytes:size}});
      assert.equal(exact.phase,'SUCCEEDED',JSON.stringify(exact));
      assert.equal((exact.data as {data:{result:number}}).data.result,size);
      const verified=await run({js:`const b=await fs.readFile(${JSON.stringify(write)});
        for (let i=0;i<b.length;i++)if(b[i]!==i%251)throw new Error('contents differ');return b.length;`,
        access:{read:[write],maxReads:1,maxWrites:0,maxBytes:size+1}});
      assert.equal(verified.phase,'SUCCEEDED',JSON.stringify(verified));
      assert.equal((verified.data as {data:{result:number}}).data.result,size);
      const pins=[['frame-first','/*'+'x'.repeat(210_000)+'*/export const value=16;'],
        ['frame-second','/*'+'x'.repeat(210_000)+'*/export const value=26;']] as const;
      for(const [name,module] of pins)await h.evalPage(`window.srcState.writeFile(${JSON.stringify(name+'.js')},
        new TextEncoder().encode(${JSON.stringify(module)}));`);
      const compiled=await run({js:'/*'+'€'.repeat(70_000)+'*/'+
        'return (await import("frame-first@1.0.0")).value+(await import("frame-second@1.0.0")).value;',
        modules:pins.map(([name,module])=>({specifier:name+'@1.0.0',path:'src/'+name+'.js',
          sha256:createHash('sha256').update(module).digest('hex')})),access:{maxReads:2,maxWrites:0}});
      assert.equal(compiled.phase,'SUCCEEDED',JSON.stringify(compiled));
      assert.equal((compiled.data as {data:{result:number}}).data.result,42);

      const output=(receipt:Record<string,unknown>)=>(receipt.data as {data:{result:unknown;consoleOutput:string[]}}).data;
      const exceeded=(receipt:Record<string,unknown>)=>{
        assert.equal(receipt.phase,'REJECTED',JSON.stringify(receipt));
        assert.equal(receipt.effectState,'NONE');
        assert.equal((receipt.data as {error:{code:string}}).error.code,'LIMIT_EXCEEDED');
      };
      const consoleLimit=64*1024;
      const outputLimit=192*1024;
      const lineOverhead=Buffer.byteLength(JSON.stringify({level:'log',args:['']}));
      for(const delta of [-1,0,1]){
        const total=consoleLimit+delta;
        const base=Math.floor(total/9);
        const perLine=Array.from({length:9},(_,i)=>base+Number(i<total%9)-lineOverhead);
        const receipt=await run({js:`try { for (const n of ${JSON.stringify(perLine)}) {
          console.log('x'.repeat(n)); } } catch {} return 42;`,access:{}});
        if(delta>0)exceeded(receipt);
        else{
          assert.equal(receipt.phase,'SUCCEEDED',JSON.stringify(receipt));
          const observed=output(receipt);
          assert.equal(observed.result,42);
          assert.equal(observed.consoleOutput.length,9);
          assert.equal(observed.consoleOutput.reduce((bytes,line)=>bytes+Buffer.byteLength(line),0),total);
        }
      }
      const outputOverhead=Buffer.byteLength(JSON.stringify({result:'',consoleOutput:[]}));
      for(const delta of [-1,0,1]){
        const size=outputLimit+delta-outputOverhead;
        const receipt=await run({js:`return 'y'.repeat(${size});`,access:{}});
        if(delta>0)exceeded(receipt);
        else{
          assert.equal(receipt.phase,'SUCCEEDED',JSON.stringify(receipt));
          const {result,consoleOutput}=output(receipt);
          assert.equal(Buffer.byteLength(JSON.stringify({result,consoleOutput})),outputLimit+delta);
          assert.equal(result,'y'.repeat(size));
        }
      }
      const subsequent=await run({js:'return 7;',access:{}});
      assert.equal(subsequent.phase,'SUCCEEDED',JSON.stringify(subsequent));
      assert.equal(output(subsequent).result,7);
    }finally{await h.close();}
  });

test('REM-R31 packaged cached compute reads do not request a storage proof for every guest read',
  {timeout:110_000},async()=>{
    let proofs=0;
    const h=await createBrowserFixture({packagedWorker:true,onStorageProof:()=>{proofs++;}});
    try{
      assert.match((await h.activateInManager()).activeState,/^Active/);
      await h.openEditor();
      await h.clickLauncherAndPair();
      await h.approvePairingInManager();
      const dev=await h.setupDevelopmentAssignment();
      await h.openEditor();
      await h.waitForConnected(15_000,dev.workspaceId);
      const reads=async(count:number)=>{
        const before=proofs,operationKey=`k2.${Date.now()}.${randomUUID()}`;
        let response=await h.mcpCall(dev.connectorId,dev.accessToken,'execute_js',{
          target:dev.target,operationKey,waitMs:5000,timeoutMs:35_000,
          js:`let bytes=0; for(let i=0;i<${count};i++) bytes+=(await fs.readFile('main.pjs')).length; return bytes;`,
          access:{read:['main.pjs'],maxReads:count},
        });
        const operationId=response.structuredContent.operationId;
        assert.equal(typeof operationId,'string');
        for(let attempt=0;attempt<5&&['ADMITTED','DISPATCHED','RUNNING'].includes(String(response.structuredContent.phase));attempt++){
          response=await h.mcpCall(dev.connectorId,dev.accessToken,'operation_status',{target:dev.target,operationKey,waitMs:5000});
          assert.equal(response.structuredContent.operationId,operationId);
        }
        const receipt=response.structuredContent;
        assert.equal(receipt.phase,'SUCCEEDED',JSON.stringify(receipt));
        return {bytes:(receipt.data as {data:{result:number}}).data.result,proofs:proofs-before};
      };
      const single=await reads(1),repeated=await reads(100);
      assert.ok(single.bytes>0);
      assert.equal(repeated.bytes,single.bytes*100);
      assert.ok(single.proofs>0);
      // Allow incidental background work without allowing proofs to scale with guest reads.
      assert.ok(repeated.proofs<=single.proofs+4,JSON.stringify({single,repeated}));
    }finally{await h.close();}
  });
