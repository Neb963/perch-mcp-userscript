import { BrowserError } from "./native-types.js";

/** Conservative side-effect-free DOM checks performed by the isolated
 * content controller before and after Firefox browser.tabs.captureTab(rect).
 * Does not pretend to prove invisible compositor surfaces not represented
 * in the DOM; those require integrated Firefox owner acceptance.
 */
export interface PreviewPixelRegion {
  x:number; y:number; width:number; height:number;
  viewportWidth:number; viewportHeight:number;
  scrollX:number; scrollY:number; dpr:number; displayScale:number;
  logicalWidth:number; logicalHeight:number;
}
function denied(message:string):never {
  throw new BrowserError("CAPTURE_DENIED",message,
    "No pixels were requested. Close overlays, reveal the complete preview and retry.");
}
function intersect(a:DOMRect,b:DOMRect):boolean{
  return Math.min(a.right,b.right)>Math.max(a.left,b.left) &&
    Math.min(a.bottom,b.bottom)>Math.max(a.top,b.top);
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
/** Only the editor's uniform positive viewport scale is admitted.
 * CSS matrices with translation, rotation, reflection or skew are not. */
function frameScale(transform:string):number{
  if(!transform||transform==='none')return 1;
  const single=/^scale\(\s*([0-9.eE+-]+)\s*\)$/.exec(transform);
  const matrix=/^matrix\(\s*([^)]*)\)$/.exec(transform);
  const values=matrix?.[1]?.split(',').map(Number);
  const scale=single?Number(single[1]):values?.length===6&&Math.abs(values[1]!)<=1e-6&&Math.abs(values[2]!)<=1e-6&&
    Math.abs(values[0]!-values[3]!)<=1e-5&&Math.abs(values[4]!)<=1e-6&&Math.abs(values[5]!)<=1e-6?values[0]:NaN;
  if(scale===undefined||!Number.isFinite(scale)||scale<=0||scale>1)
    denied("Output frame transform is not a verified uniform viewport scale.");
  return scale;
}
function nonDefault(st:CSSStyleDeclaration,key:string,allowed:string[]):boolean{
  const value=st.getPropertyValue(key).trim();
  return value!==''&&!allowed.includes(value);
}
function pixels(st:CSSStyleDeclaration,key:string):number{
  const value=st.getPropertyValue(key).trim();
  if(value==='0')return 0;
  if(!/^(?:\d+(?:\.\d+)?|\.\d+)px$/.test(value))
    denied("Output frame border or padding cannot be measured.");
  return Number.parseFloat(value);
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
  const w=win.innerWidth,h=win.innerHeight,scrollX=win.scrollX,scrollY=win.scrollY;
  if(!Number.isFinite(scrollX)||!Number.isFinite(scrollY)||scrollX<0||scrollY<0)
    denied("Document scroll position cannot be verified.");
  const frameStyle=win.getComputedStyle(frame),displayScale=frameScale(frameStyle.transform);
  const logicalWidth=frame.clientWidth,logicalHeight=frame.clientHeight;
  if(!Number.isSafeInteger(logicalWidth)||!Number.isSafeInteger(logicalHeight)||logicalWidth<1||logicalHeight<1)
    denied("Logical preview dimensions cannot be verified.");
  for(const side of ['left','right','top','bottom'])
    if(pixels(frameStyle,'padding-'+side)!==0)denied("Preview frame padding is not capturable.");
  const left=pixels(frameStyle,'border-left-width'),right=pixels(frameStyle,'border-right-width');
  const top=pixels(frameStyle,'border-top-width'),bottom=pixels(frameStyle,'border-bottom-width');
  if(Math.abs(bounds.width-(logicalWidth+left+right)*displayScale)>1||
    Math.abs(bounds.height-(logicalHeight+top+bottom)*displayScale)>1)
    denied("Preview dimensions do not match the verified viewport scale.");
  if(!rectFinite(bounds)||bounds.width<1||bounds.height<1||
      !Number.isFinite(w)||!Number.isFinite(h)||w<1||h<1||
      bounds.x<0||bounds.y<0||bounds.right>w||bounds.bottom>h)
    denied("Output frame is clipped, outside viewport or oversized.");
  const ancestors=new Set<Element>();
  let node:Element|null=frame;
  while(node){
    ancestors.add(node);
    const st=win.getComputedStyle(node);
    if(!styleVisible(st)||Number(st.opacity||"1")!==1||
       (node!==frame&&nonDefault(st,'transform',['none']))||
       ['filter','backdrop-filter','clip-path','perspective','mask-image','scale','rotate','translate'].some(
         key=>nonDefault(st,key,['none']))||
       nonDefault(st,'mix-blend-mode',['normal'])||
       nonDefault(st,'zoom',['1','normal'])||
       ['border-top-left-radius','border-top-right-radius','border-bottom-left-radius','border-bottom-right-radius'].some(
         key=>nonDefault(st,key,['0','0px','0%'])))
      denied("Preview or ancestor has uncertain transform, clipping or opacity.");
    if(node===frame){
      if(Number(st.opacity||"1")!==1 || !opaque(st.backgroundColor) ||
        (st.mixBlendMode&&st.mixBlendMode!=="normal"))
        denied("Output frame does not have an opaque, isolated background.");
    } else if(["hidden","clip","scroll","auto"].includes(st.overflowX) ||
              ["hidden","clip","scroll","auto"].includes(st.overflowY)) {
      const parentRect=node.getBoundingClientRect();
      if(!rectFinite(parentRect)||parentRect.left>bounds.left||
        parentRect.top>bounds.top||
        parentRect.right<bounds.right||
        parentRect.bottom<bounds.bottom)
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
  // Firefox ImageDetails.rect uses CSS page coordinates, not viewport
  // coordinates. Round inward after excluding scaled iframe borders, so
  // fractional positioning cannot include neighboring editor pixels.
  // https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/API/extensionTypes/ImageDetails
  const x=Math.ceil(bounds.left+scrollX+left*displayScale);
  const y=Math.ceil(bounds.top+scrollY+top*displayScale);
  const width=Math.floor(bounds.right+scrollX-right*displayScale)-x;
  const height=Math.floor(bounds.bottom+scrollY-bottom*displayScale)-y;
  if(![x,y,width,height].every(Number.isSafeInteger)||width<1||height<1||
      width>maxDimension||height>maxDimension)
    denied("Exact inward preview rectangle is empty or oversized.");
  return {x,y,width,height,viewportWidth:w,viewportHeight:h,scrollX,scrollY,
    dpr:win.devicePixelRatio,displayScale,logicalWidth,logicalHeight};
}
export function samePreviewPixelRegion(a:PreviewPixelRegion,b:PreviewPixelRegion):boolean{
  return Object.keys(a).length===12&&Object.keys(b).length===12&&
    (Object.keys(a) as (keyof PreviewPixelRegion)[])
      .every(key=>Number.isFinite(a[key])&&a[key]===b[key]);
}
