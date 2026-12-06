import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { build } from 'esbuild';
import { createBrowserFixture } from './firefox-harness.js';

test('REM-R32 Firefox aborts a queued revoked transaction and retains the exact atomic publication after restart',
  { timeout: 90_000 }, async () => {
    const bundle = await build({
      entryPoints: ['tests/fixtures/firefox-transaction-fence.ts'],
      bundle: true, write: false, format: 'iife', globalName: 'perchFenceFixture', target: 'firefox153',
    });
    const harness = await createBrowserFixture();
    try {
      const db = JSON.stringify('perch-fence-fixture-' + crypto.randomUUID());
      await harness.openManager();
      const result = await harness.evalPage<{
        retained: string; outcome: string; commits: boolean[]; ids: string[]; durability: string;
      }>(bundle.outputFiles[0]!.text + '\nreturn perchFenceFixture.run(' + db + ');');
      assert.equal(result.outcome, 'SCOPE_DENIED');
      assert.equal(result.retained, 'prior');
      assert.equal(result.durability, 'strict');
      assert.equal(result.commits.filter(Boolean).length, 1);
      await harness.restartBrowser();
      await harness.openManager();
      const reread = await harness.evalPage<{
        value: string; root: { fields: { generation: number } }; phases: string[];
      }>(bundle.outputFiles[0]!.text + '\nreturn perchFenceFixture.run(' + db + ',' + JSON.stringify(result.ids) + ');');
      assert.equal(reread.value, 'prior');
      assert.equal(reread.root.fields.generation, result.commits.indexOf(true) + 1);
      assert.deepEqual(reread.phases, result.commits.map(commit => commit ? 'PUBLISHED' : 'PUBLISHING'));
    } finally {
      await harness.close();
    }
  });

test('REM-R08 Firefox expires the original publication permit inside a queued strict transaction',
  {timeout:60_000},async()=>{
    const bundle=await build({entryPoints:['tests/fixtures/firefox-transaction-fence.ts'],bundle:true,write:false,
      format:'iife',globalName:'perchFenceFixture',target:'firefox153'});
    const harness=await createBrowserFixture();
    try{
      await harness.openManager();
      const database=JSON.stringify('perch-expiry-fixture-'+crypto.randomUUID());
      const result=await harness.evalPage<{outcome:string;registered:boolean;durability:string;
        check:{root:unknown;stage:{phase:string}}}>(bundle.outputFiles[0]!.text+
        '\nreturn perchFenceFixture.runPublicationExpiry('+database+');');
      assert.equal(result.outcome,'TIMEOUT');
      assert.equal(result.registered,true);
      assert.equal(result.durability,'strict');
      assert.equal(result.check.root,null);
      assert.equal(result.check.stage.phase,'PUBLISHING');
    }finally{await harness.close();}
  });

test('REM-R30 Firefox expires an original transfer inside the strict scratch root transaction',
  {timeout:60_000},async()=>{
    const bundle=await build({entryPoints:['tests/fixtures/firefox-transaction-fence.ts'],bundle:true,write:false,
      format:'iife',globalName:'perchFenceFixture',target:'firefox153'});
    const harness=await createBrowserFixture();
    try{
      await harness.openManager();
      const database=JSON.stringify('perch-transfer-expiry-fixture-'+crypto.randomUUID());
      const result=await harness.evalPage<{outcome:string;registered:boolean;durability:string;
        check:{root:unknown;stage:{phase:string};transferUnchanged:boolean;chunk:string}}>(bundle.outputFiles[0]!.text+
        '\nreturn perchFenceFixture.runPublicationExpiry('+database+',"transfer");');
      assert.equal(result.outcome,'RESULT_EXPIRED');
      assert.equal(result.registered,true);
      assert.equal(result.durability,'strict');
      assert.equal(result.check.root,null);
      assert.equal(result.check.stage.phase,'PUBLISHING');
      assert.equal(result.check.transferUnchanged,true);
      assert.equal(result.check.chunk,'Kg==');
    }finally{await harness.close();}
  });

test('REM-R33 packaged Firefox records physical usage and completes another Binding at ordinary capacity',
  { timeout: 120_000 }, async () => {
    const bundle=await build({
      entryPoints:['tests/fixtures/firefox-transaction-fence.ts'],
      bundle:true,write:false,format:'iife',globalName:'perchFenceFixture',target:'firefox153',
    });
    const harness=await createBrowserFixture();
    try {
      await harness.openManager();
      const result=await harness.evalPage<{
        full:{installationRemaining:{bytes:number};binding:{bytes:number};bindingMaximum:{bytes:number}};
        admission:string; bindingB:{bytes:number;count:number};
        usageBefore:number|null;usageAfter:number|null;
        completed:{status:string;gatewayAcceptedAt:number};stop:boolean;activation:{enabled:boolean};
      }>(bundle.outputFiles[0]!.text+'\nreturn perchFenceFixture.runCapacity("perch-physical-quota-fixture");');
      assert.equal(result.full.installationRemaining.bytes,0);
      assert.equal(result.full.bindingMaximum.bytes,64*1024*1024);
      assert.ok(result.full.binding.bytes>40*1024*1024 && result.full.binding.bytes<48*1024*1024);
      assert.equal(result.admission,'STORAGE_QUOTA');
      assert.equal(result.completed.status,'SUCCEEDED');
      assert.ok(result.completed.gatewayAcceptedAt>0);
      assert.equal(result.stop,true);
      assert.deepEqual(result.activation,{enabled:false});
      assert.equal(result.bindingB.count,1);
      assert.ok(result.usageAfter!==null && result.usageBefore!==null && result.usageAfter>result.usageBefore);
      const legacy=await harness.evalPage<{bytes:number;before:{bytes:number;count:number};
        after:{bytes:number;count:number};outcome:string;retained:string;blocked:unknown}>(
        bundle.outputFiles[0]!.text+'\nreturn perchFenceFixture.runLegacyLedger("perch-legacy-quota-fixture");');
      assert.equal(legacy.outcome,'STORAGE_UNAVAILABLE');
      assert.ok(legacy.before.bytes<legacy.bytes);
      assert.deepEqual(legacy.after,{bytes:legacy.bytes,count:1});
      assert.equal(legacy.retained,'same entry retained after downgrade');
      assert.equal(legacy.blocked,null);
    } finally {
      await harness.close();
    }
  });

test('REM-R14 reserved completion and late observation survive physical capacity exhaustion and Firefox restart',
  {timeout:180_000},async()=>{
    const bundle=await build({entryPoints:['tests/fixtures/firefox-transaction-fence.ts'],bundle:true,write:false,
      format:'iife',globalName:'perchFenceFixture',target:'firefox153'});
    const harness=await createBrowserFixture();
    // Independent SHA-256 oracle; the fixture uses only ASCII field names.
    const canonical=(value:unknown):string=>Array.isArray(value)?'['+value.map(canonical).join(',')+']':
      value!==null&&typeof value==='object'?'{'+Object.keys(value).sort()
        .map(key=>JSON.stringify(key)+':'+canonical((value as Record<string,unknown>)[key])).join(',')+'}':
      JSON.stringify(value);
    const sha=(value:string)=>createHash('sha256').update(value,'utf8').digest('hex');
    const receipt=(value:unknown)=>'v2:'+sha(canonical(value));
    try{
      const db=JSON.stringify('perch-completion-capacity-'+crypto.randomUUID());
      await harness.openManager();
      // The fixture bundle runs inside a Marionette sandbox. Resolve the
      // native browser AbortSignal from its extension Window, not a polyfill.
      const source='const AbortSignal=window.AbortSignal;\n'+bundle.outputFiles[0]!.text;
      const result=await harness.evalPage<Awaited<ReturnType<typeof import('../fixtures/firefox-transaction-fence.js').runCompletionCapacity>>>(
        source+'\nreturn perchFenceFixture.runCompletionCapacity('+db+');');
      const reserve=384*1024+2048;
      assert.deepEqual(result.reserved,[reserve,reserve]);
      assert.deepEqual(result.started,[1000,reserve-128,reserve]);
      assert.equal(result.full.installationRemaining.bytes,0);
      assert.ok(result.full.binding.bytes>40*1024*1024);
      assert.equal(result.denied,'STORAGE_QUOTA');
      assert.equal(result.startDenied,'SCOPE_DENIED');
      assert.equal(result.freshDenied,'STORAGE_QUOTA');
      assert.equal(result.refusedUnchanged,true);
      assert.equal(result.refusedAbsent,true);
      assert.equal(result.freshAbsent,true);
      assert.equal(result.recoveredDue,60_000);
      assert.equal(result.relayDue,60_000+24*60*60*1000);
      assert.equal(result.primaryAcknowledged,true);
      assert.equal(result.lateRoom,0);
      assert.equal(result.ackRoom,0);
      assert.equal(result.lateKey,result.key);
      assert.equal(result.retryDue,61_000);
      assert.equal(result.retained.projected,true);
      assert.equal(result.retained.journalStatus,'UNKNOWN');
      assert.equal(result.retained.primary,result.primaryBefore);
      assert.equal(result.retained.primary,result.retained.primaryStored);
      assert.equal(result.retained.primary,result.retained.journal);
      assert.equal(result.retained.primaryAccepted,true);
      assert.equal(result.retained.primaryReceipt,receipt(result.primaryResult));
      assert.equal(result.retained.lateReceipt,null);
      assert.equal(result.retained.lateAccepted,null);
      assert.equal(result.retained.lateReserve,null);
      const lateResult={operationId:result.operationId,status:'SUCCEEDED',effectState:'VERIFIED',
        data:{fixture:'\u{1f600}'.repeat(45_000)}};
      const lateTerminal={operationId:result.operationId,tool:'write',epoch:5,deadlineMs:60_000,
        digest:'b'.repeat(64),createdAt:100,status:'SUCCEEDED',segments:[],steps:[],result:lateResult,resultExpiresAt:700_000};
      assert.equal(result.retained.late,sha(JSON.stringify(lateTerminal)));
      assert.equal(result.retained.lateStored,result.retained.late);
      assert.deepEqual(result.requests.map(r=>[r.phase,r.receipt]),
        [['UNKNOWN',receipt(result.primaryResult)],['SUCCEEDED',receipt(lateResult)]]);
      await harness.restartBrowser();
      await harness.openManager();
      const restarted=await harness.evalPage<Awaited<ReturnType<typeof import('../fixtures/firefox-transaction-fence.js').resumeCompletionCapacity>>>(
        source+'\nreturn perchFenceFixture.resumeCompletionCapacity('+db+','+
        JSON.stringify(result.key)+','+JSON.stringify(result.journal)+','+result.retryDue+');');
      assert.deepEqual(restarted.before,result.retained);
      assert.deepEqual(restarted.requests,[result.requests[1]]);
      assert.equal(restarted.drained,null);
      assert.equal(restarted.again,null);
      assert.deepEqual(restarted.after,{...result.retained,lateReceipt:receipt(lateResult),
        lateAccepted:false,dueAt:Number.MAX_SAFE_INTEGER});
    }finally{await harness.close();}
  });
