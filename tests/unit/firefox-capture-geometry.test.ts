import { test } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { measurePreviewPixelRegion, samePreviewPixelRegion } from "../../apps/extension/src/capture-geometry.js";

test("preview geometry rejects pointer-events-none overlay, transparent frame and clipped rectangle",()=>{
  const dom=new JSDOM("<!doctype html><html><body><div id='host'><iframe id='outputIframeEl' style='background-color:white;transform:none;border:0px;padding:0px'></iframe></div></body></html>",{
    url:"https://perchance.org/test",pretendToBeVisual:true,
  });
  const doc=dom.window.document;
  const frame=doc.querySelector("iframe")!;
  for(let p=frame.parentElement;p;p=p.parentElement)p.setAttribute("style","transform:none");
  Object.defineProperties(frame,{clientWidth:{configurable:true,value:200},clientHeight:{configurable:true,value:100}});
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
  Object.defineProperty(frame,"getBoundingClientRect",{configurable:true,value:()=>new dom.window.DOMRect(10.25,20.5,202,102)});
  Object.defineProperties(frame,{clientWidth:{configurable:true,value:400},clientHeight:{configurable:true,value:200}});
  Object.defineProperties(dom.window,{scrollX:{configurable:true,value:30},scrollY:{configurable:true,value:50},
    devicePixelRatio:{configurable:true,value:2}});
  frame.style.transform="scale(0.5)";frame.style.border="2px solid black";
  const scaled=measurePreviewPixelRegion(frame,doc);
  assert.deepEqual(scaled,{x:42,y:72,width:199,height:99,viewportWidth:1024,viewportHeight:768,
    scrollX:30,scrollY:50,dpr:2,displayScale:0.5,logicalWidth:400,logicalHeight:200});
  assert.equal(samePreviewPixelRegion(scaled,{...scaled,dpr:1}),false);
  assert.equal(samePreviewPixelRegion(scaled,{...scaled,scrollY:51}),false);
  frame.style.transform="rotate(1deg)";
  assert.throws(()=>measurePreviewPixelRegion(frame,doc),/transform/);
  frame.style.transform="matrix(0.5,0,0,0.5,0,0)";
  assert.deepEqual(measurePreviewPixelRegion(frame,doc),scaled);
  frame.parentElement!.style.opacity="0.5";
  assert.throws(()=>measurePreviewPixelRegion(frame,doc),/opacity/);
  dom.window.close();
});
