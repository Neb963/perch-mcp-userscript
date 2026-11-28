import { BrowserError } from "../../userscript/src/native-types.js";

/** Conservative side-effect-free DOM checks performed by the isolated
 * content controller before and after Firefox browser.tabs.captureTab(rect).
 * Does not pretend to prove invisible compositor surfaces not represented
 * in the DOM; those require integrated Firefox owner acceptance.
 */
export interface PreviewPixelRegion {
  x:number; y:number; width:number; height:number;
  viewportWidth:number; viewportHeight:number;
}
function denied(message:string):never {
  throw new BrowserError("CAPTURE_DENIED",message,
    "No pixels were requested. Close overlays, reveal the complete preview and retry.");
}
function intersect(a:DOMRect,b:DOMRect):boolean{
  return Math.min(a.right,b.right)>Math.max(a.left,b.left)+0.1 &&
    Math.min(a.bottom,b.bottom)>Math.max(a.top,b.top)+0.1;
}
function opaque(color:string):boolean {
  if(color==="transparent"||!color)return false;
  if(/^rgb\(\s*\d+\s*,\s*\d+\s*,\s*\d+\s*\)$/.test(color))return true;
  const alpha=/^rgba\(\s*\d+\s*,\s*\d+\s*,\s*\d+\s*,\s*(?:1(?:\.0+)?)\s*\)$/.exec(color);
  return !!alpha;
}
function styleVisible(style:CSSStyleDeclaration):boolean{
  return style.display!=="none" && style.visibility!=="hidden" &&
    style.visibility!=="collapse" && Number(style.opacity||"1")>0;
}
function rectFinite(r:DOMRect):boolean{
  return [r.x,r.y,r.width,r.height,r.right,r.bottom].every(Number.isFinite);
}
/** Caller must independently verify Target/Grant/Binding/Epoch and the actual
 * PreviewRevision; this function validates only the current DOM surface.
 */
export function measurePreviewPixelRegion(frame: HTMLIFrameElement,
  document: Document,maxDimension:1024|2048=1024):PreviewPixelRegion {
  const win=document.defaultView;
  if(!win || !frame.isConnected || frame.ownerDocument!==document ||
      frame.id!=="outputIframeEl" ||
      document.querySelectorAll("#outputIframeEl").length!==1 ||
      document.querySelector("#outputIframeEl")!==frame)
    denied("There is no unique current output preview frame.");
  if(document.visibilityState!=="visible"||document.hidden ||
      document.fullscreenElement && document.fullscreenElement!==frame)
    denied("Output preview is hidden or covered by fullscreen content.");
  const view=win.visualViewport;
  if(view&&(Math.abs(view.scale-1)>0.001||Math.abs(view.offsetLeft)>0.01||
      Math.abs(view.offsetTop)>0.01))
    denied("Viewport magnification or offset makes capture ambiguous.");
  if(!Number.isFinite(win.devicePixelRatio)||win.devicePixelRatio<=0)
    denied("Browser device scaling is invalid.");
  const bounds=frame.getBoundingClientRect();
  const w=win.innerWidth,h=win.innerHeight;
  if(!rectFinite(bounds)||bounds.width<1||bounds.height<1||
      !Number.isFinite(w)||!Number.isFinite(h)||w<1||h<1||
      bounds.x<0||bounds.y<0||bounds.right>w||bounds.bottom>h||
      bounds.width>maxDimension||bounds.height>maxDimension)
    denied("Output frame is clipped, outside viewport or oversized.");
  const ancestors=new Set<Element>();
  let node:Element|null=frame;
  while(node){
    ancestors.add(node);
    const st=win.getComputedStyle(node);
    if(!styleVisible(st)||st.transform!=="none"||
       (st.filter&&st.filter!=="none")||
       (st.clipPath&&st.clipPath!=="none")||
       (st.zoom&&st.zoom!=="1"&&st.zoom!=="normal"))
      denied("Preview or ancestor has uncertain transform, clipping or opacity.");
    if(node===frame){
      if(Number(st.opacity||"1")!==1 || !opaque(st.backgroundColor) ||
        (st.mixBlendMode&&st.mixBlendMode!=="normal"))
        denied("Output frame does not have an opaque, isolated background.");
    } else if(["hidden","clip","scroll","auto"].includes(st.overflowX) ||
              ["hidden","clip","scroll","auto"].includes(st.overflowY)) {
      const parentRect=node.getBoundingClientRect();
      if(!rectFinite(parentRect)||parentRect.left>bounds.left+0.1||
        parentRect.top>bounds.top+0.1||
        parentRect.right<bounds.right-0.1||
        parentRect.bottom<bounds.bottom-0.1)
        denied("Ancestor clipping intersects the output frame.");
    }
    node=node.parentElement;
  }
  // Check every visible sibling surface, not only elementsFromPoint.
  // This catches pointer-events:none overlays that hit-testing misses.
  const nodes=document.querySelectorAll("*");
  if(nodes.length>8192)denied("Preview host DOM is too large for complete overlap inspection.");
  for(const element of nodes){
    if(ancestors.has(element) || frame.contains(element)) continue;
    const st=win.getComputedStyle(element);
    if(!styleVisible(st))continue;
    const rect=element.getBoundingClientRect();
    if(rectFinite(rect)&&intersect(rect,bounds))
      denied("An unrelated DOM surface intersects the preview rectangle.");
    if(element.shadowRoot)
      denied("Open shadow DOM needs a dedicated compositor overlap audit.");
  }
  return {x:bounds.x,y:bounds.y,width:bounds.width,height:bounds.height,
    viewportWidth:w,viewportHeight:h};
}
export function samePreviewPixelRegion(a:PreviewPixelRegion,b:PreviewPixelRegion):boolean{
  return (Object.keys(a) as (keyof PreviewPixelRegion)[])
    .every(key=>Number.isFinite(a[key])&&Math.abs(a[key]-b[key])<0.01);
}
