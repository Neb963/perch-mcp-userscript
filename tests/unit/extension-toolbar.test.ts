import test from "node:test";
import assert from "node:assert/strict";
import { openToolbar } from "../../apps/extension/src/toolbar.js";
import { OPEN_MANAGER_MESSAGE } from "../../apps/extension/src/protocol.js";

type Message={type?:string;requestId?:string};
function fixture(mode:"ok"|"error"|"wrong"|"inactive"="ok") {
  const calls:{tabs:number;options:number;requestId?:string;frameId?:number}={
    tabs:0,options:0};
  const api={
    tabs:{sendMessage:async(id:number,message:unknown,options:{frameId:number})=>{
      calls.tabs++;const data=message as Message;
      assert.equal(id,21);
      assert.equal(data.type,OPEN_MANAGER_MESSAGE);
      assert.match(data.requestId??"",/^[0-9a-f-]{36}$/);
      calls.requestId=data.requestId;calls.frameId=options.frameId;
      if(mode==="error")throw new Error("No content script");
      if(mode==="wrong")return {ok:true,requestId:"a-different-message"};
      if(mode==="inactive")return {ok:false,requestId:data.requestId};
      return {ok:true,requestId:data.requestId};
    }},
    runtime:{openOptionsPage:async()=>{calls.options++;}},
  };
  return {api,calls};
}
test("toolbar opens exactly the active editor top-frame console",async()=>{
  const f=fixture();
  assert.equal(await openToolbar(f.api,
    {id:21,url:"https://perchance.org/test-generator#edit"}),"EDITOR");
  assert.deepEqual([f.calls.tabs,f.calls.options,f.calls.frameId],[1,0,0]);
});
test("inactive and unresponsive editors fall back to activation/options",async()=>{
  for(const mode of ["error","wrong","inactive"] as const){
    const f=fixture(mode);
    assert.equal(await openToolbar(f.api,
      {id:21,url:"https://perchance.org/test-generator#edit"}),"OPTIONS");
    assert.deepEqual([f.calls.tabs,f.calls.options],[1,1]);
  }
});
test("toolbar never messages unsupported or malformed tabs",async()=>{
  for(const tab of [undefined,{}, {id:-1,url:"https://perchance.org/a"},
    {id:21,url:"https://perchance.org.evil/a"},
    {id:21,url:"http://perchance.org/a"},
    {id:21,url:"https://perchance.org/login"},
    {id:21,url:"not a URL"}]){
    const f=fixture();
    assert.equal(await openToolbar(f.api,tab),"OPTIONS");
    assert.deepEqual([f.calls.tabs,f.calls.options],[0,1]);
  }
});
