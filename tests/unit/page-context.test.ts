import test from "node:test";
import assert from "node:assert/strict";
import {resolveNativePageRealm} from "../../apps/extension/src/page-context.js";
test("Firefox content wrapper resolves the native page without exposing extension APIs",()=>{
  const page={app:{data:{generator:{id:123,name:"fixture"}}},srcState:{getDraftId:()=>""}};
  const isolated={wrappedJSObject:page,secret:()=>assert.fail("No privileged access")};
  assert.equal(resolveNativePageRealm(isolated),page);
  assert.equal((resolveNativePageRealm(isolated) as typeof page).srcState.getDraftId(),"");
  assert.equal("secret" in page,false);
});
test("missing, invalid, throwing and self-referential wrappers fail closed",()=>{
  const self:Record<string,unknown>={};self.wrappedJSObject=self;
  for(const input of [undefined,null,{},self,{wrappedJSObject:null},{wrappedJSObject:"page"},
    {get wrappedJSObject(){throw new Error("unavailable");}}])
    assert.equal(resolveNativePageRealm(input),undefined);
});
