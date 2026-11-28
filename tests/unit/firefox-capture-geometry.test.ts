import { test } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { measurePreviewPixelRegion, samePreviewPixelRegion } from "../../apps/extension/src/capture-geometry.js";

test("preview geometry rejects pointer-events-none overlay, transparent frame and clipped rectangle",()=>{
  const dom=new JSDOM("<!doctype html><html><body><div id='host'><iframe id='outputIframeEl' style='background-color:white;transform:none'></iframe></div></body></html>",{
    url:"https://perchance.org/test",pretendToBeVisual:true,
  });
  const doc=dom.window.document;
  const frame=doc.querySelector("iframe")!;
  for(let p=frame.parentElement;p;p=p.parentElement)p.setAttribute("style","transform:none");
  const bounds=new dom.window.DOMRect(10,20,200,100);
  Object.defineProperty(frame,"getBoundingClientRect",{configurable:true,value:()=>bounds});
  const observed=measurePreviewPixelRegion(frame,doc);
  assert.deepEqual([observed.x,observed.y,observed.width,observed.height],
    [10,20,200,100]);
  assert.ok(samePreviewPixelRegion(observed,{...observed}));
  assert.equal(samePreviewPixelRegion(observed,{...observed,x:11}),false);

  const overlay=doc.createElement("div");
  overlay.style.pointerEvents="none";
  overlay.style.transform="none";
  overlay.style.display="block";
  doc.body.appendChild(overlay);
  Object.defineProperty(overlay,"getBoundingClientRect",{
    value:()=>new dom.window.DOMRect(50,40,20,20),
  });
  assert.throws(()=>measurePreviewPixelRegion(frame,doc),/intersects/);
  overlay.remove();
  frame.style.backgroundColor="transparent";
  assert.throws(()=>measurePreviewPixelRegion(frame,doc),/opaque/);
  frame.style.backgroundColor="white";
  Object.defineProperty(frame,"getBoundingClientRect",{
    configurable:true,value:()=>new dom.window.DOMRect(900,20,200,100),
  });
  assert.throws(()=>measurePreviewPixelRegion(frame,doc),/clipped/);
  dom.window.close();
});
