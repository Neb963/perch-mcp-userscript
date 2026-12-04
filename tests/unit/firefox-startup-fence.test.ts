import assert from 'node:assert/strict';
import test from 'node:test';
import {runInNewContext} from 'node:vm';
import {setImmediate} from 'node:timers/promises';
import {build} from 'esbuild';
import {BOOT_CHANNEL} from '../../apps/extension/src/activation-handler.js';
import {INSTALLATION_KEY} from '../../apps/extension/src/activation.js';
import {PAUSE_MESSAGE} from '../../apps/extension/src/protocol.js';

test('REM-R01 Firefox Pause fences startup across each external response and DOM readiness',async t=>{
  const {outputFiles}=await build({entryPoints:['apps/extension/src/content.ts'],
    bundle:true,write:false,platform:'browser',format:'iife',logLevel:'error'});
  const script=outputFiles[0]!.text;
  for(const barrier of ['activation reply','identity reply','DOM readiness','Gateway initialization'] as const){
    await t.test(barrier,async()=>{
      const listeners:Array<(message:unknown,sender:unknown)=>Promise<unknown>|undefined>=[];
      let finishRequest!:()=>void;
      let ready!:()=>void;
      let mounts=0;
      const observed:string[]=[];
      const warnings:unknown[]=[];
      const document={readyState:barrier==='DOM readiness'?'loading':'complete',
        addEventListener(name:string,listener:()=>void){assert.equal(name,'DOMContentLoaded');ready=listener;},
        createElement(){mounts++;throw new Error('A paused document must not mount a manager.');}};
      const window={wrappedJSObject:{},get top(){return this;},get self(){return this;}};
      const url='moz-extension://fixture/';
      const runtime={id:'fixture',getURL:(path:string)=>url+path,
        onMessage:{addListener(listener:typeof listeners[number]){listeners.push(listener);}},
        sendMessage(request:{type:string;requestId:string;key?:string;command?:{action:string}}){
          const base={ok:true,requestId:request.requestId};
          let stage:string;
          let response:unknown;
          if(request.type===BOOT_CHANNEL){stage='activation reply';response={...base,active:true};}
          else if(request.key===INSTALLATION_KEY){
            stage='identity reply';response={...base,found:true,value:crypto.randomUUID()};
          }else{
            assert.equal(request.command?.action,'initialize');
            stage='Gateway initialization';response={...base,configuration:{paired:false,origin:''}};
          }
          observed.push(stage);
          if(stage!==barrier)return Promise.resolve(response);
          return new Promise(resolve=>{finishRequest=()=>resolve(response);});
        }};
      runInNewContext(script,{window,document,location:{origin:'https://perchance.org',pathname:'/fixture'},
        browser:{runtime},cloneInto:(value:unknown)=>value,crypto,performance,TextEncoder,TextDecoder,AbortController,
        setTimeout,clearTimeout,console:{warn:(_:string,info:unknown)=>warnings.push(info)}});
      await setImmediate();
      if(barrier==='DOM readiness')assert.equal(typeof ready,'function');
      else assert.equal(observed.at(-1),barrier);
      const requestId=crypto.randomUUID();
      const replies=listeners.map(listener=>listener({type:PAUSE_MESSAGE,requestId},
        {id:runtime.id,url:url+'background.html'})).filter(reply=>reply!==undefined);
      assert.equal(replies.length,1);
      const ack=await replies[0];
      assert.deepEqual(JSON.parse(JSON.stringify(ack)),{ok:true,requestId,paused:true});
      if(barrier==='DOM readiness')ready();
      else finishRequest();
      await setImmediate();
      const expected=['activation reply','identity reply','Gateway initialization'];
      assert.deepEqual(observed,expected.slice(0,barrier==='DOM readiness'?2:expected.indexOf(barrier)+1));
      assert.equal(mounts,0);
      assert.deepEqual(warnings,[]);
    });
  }
});
