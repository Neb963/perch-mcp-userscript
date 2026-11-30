import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { RuntimeTools } from '../../apps/extension/src/runtime-tools.js';
import { MemoryStore } from '../../apps/extension/src/storage.js';
import type { RuntimeContext } from '../../apps/extension/src/controller.js';

test('retired runtime tools fail closed before touching source, storage, preview or providers',async()=>{
  const dom=new JSDOM('<body>');
  try {
    let calls=0;
    const forbidden=()=>{calls++;throw new Error('Retired operation reached an effect boundary');};
    const tools=new RuntimeTools({},new MemoryStore(),dom.window.document,'unused',undefined,forbidden);
    const context=new Proxy({} as RuntimeContext,{get:forbidden});
    for(const name of ['generate_image','generate_music','upload_file','read_image','read_b64_file',
      'save_b64_file','execute_js','fetch_url','fetch_generator','page_eval','page_refresh','set_viewport_size',
      'capture_page_image','preview_diagnostics','generator_info']){
      assert.equal(tools.supports(name),false);
      await assert.rejects(tools.call(name,{},context),{code:'UPGRADE_REQUIRED'});
    }
    assert.equal(calls,0);
    tools.dispose();
  } finally {dom.window.close();}
});
