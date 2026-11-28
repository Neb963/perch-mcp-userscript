import {test} from "node:test";
import assert from "node:assert/strict";
import {writerKind,canSupersedeLiveBrowserLease} from "../../apps/gateway/src/writer-exclusion.js";

test("single-XPI cutover cannot preempt a live legacy lease merely from a Binding revision",()=>{
 assert.equal(writerKind(undefined),"legacy");
 assert.equal(writerKind("firefox-xpi"),"firefox-xpi");
 assert.throws(()=>writerKind("untrusted-companion"),/INVALID_CLIENT_KIND/);
 for(const pair of [
   ["firefox-xpi","legacy"],["legacy","firefox-xpi"],
   ["firefox-xpi","firefox-xpi"],
 ] as const){
   assert.equal(canSupersedeLiveBrowserLease(pair[0],pair[1],true,1,10),
     false,pair.join(" -> "));
 }
});
test("legacy v2 normal higher-revision takeover is retained; equal/lower cannot",()=>{
 assert.equal(canSupersedeLiveBrowserLease("legacy","legacy",true,1,2),true);
 assert.equal(canSupersedeLiveBrowserLease("legacy","legacy",true,2,2),false);
 assert.equal(canSupersedeLiveBrowserLease("legacy","legacy",true,3,2),false);
 assert.equal(canSupersedeLiveBrowserLease("legacy","legacy",false,1,2),false);
 assert.equal(canSupersedeLiveBrowserLease("legacy","legacy",true,NaN,3),false);
});
