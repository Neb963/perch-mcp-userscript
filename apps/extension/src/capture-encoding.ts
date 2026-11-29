import {BrowserError,base64ToBytes,bytesToBase64,digest} from './native-types.js';
import type {VerifiedPng} from './capture-png.js';

export type CaptureFormat='png'|'jpeg'|'webp';
export type CaptureMime='image/png'|'image/jpeg'|'image/webp';
export interface EncodedCapture {
  content:[{type:'image';mimeType:CaptureMime;data:string}];
  sha256:string;byteLength:number;width:number;height:number;
}
type LossyMime=Exclude<CaptureMime,'image/png'>;
type Encoder=(png:Uint8Array,width:number,height:number,mime:LossyMime,quality:number)=>Promise<Blob>;
type Decoder=(blob:Blob)=>Promise<{width:number;height:number}>;
function invalid(code:string,message:string):never{
  throw new BrowserError(code,message,'Discard pixels; inspect the original operation before retrying.');
}
async function decode(blob:Blob){
  if(typeof createImageBitmap!=='function')invalid('UNSUPPORTED_INTERFACE','Firefox image decoder unavailable.');
  const bitmap=await createImageBitmap(blob);
  try{return {width:bitmap.width,height:bitmap.height};}finally{bitmap.close();}
}
async function encode(png:Uint8Array,width:number,height:number,mime:LossyMime,quality:number){
  if(typeof OffscreenCanvas!=='function'||typeof createImageBitmap!=='function')
    invalid('UNSUPPORTED_INTERFACE','Firefox isolated image encoder unavailable.');
  const bitmap=await createImageBitmap(new Blob([new Uint8Array(png)],{type:'image/png'}));
  try{
    if(bitmap.width!==width||bitmap.height!==height)invalid('INVALID_IMAGE','Verified crop dimensions changed.');
    const canvas=new OffscreenCanvas(width,height),ctx=canvas.getContext('2d',{alpha:false});
    if(!ctx)invalid('UNSUPPORTED_INTERFACE','Firefox isolated image encoding context unavailable.');
    // No resizing, editor rendering, external source, or synthetic fallback.
    ctx.drawImage(bitmap,0,0);
    return await canvas.convertToBlob({type:mime,quality});
  }finally{bitmap.close();}
}
function signature(bytes:Uint8Array,mime:LossyMime):boolean{
  if(mime==='image/jpeg')return bytes.length>=4&&bytes[0]===255&&bytes[1]===216&&
    bytes[2]===255&&bytes.at(-2)===255&&bytes.at(-1)===217;
  return bytes.length>=20&&String.fromCharCode(...bytes.subarray(0,4))==='RIFF'&&
    String.fromCharCode(...bytes.subarray(8,12))==='WEBP'&&
    new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength).getUint32(4,true)===bytes.length-8;
}
/** Conversion is downstream of the independent PNG pixel and geometry check.
 * Native Firefox codec output is verified again before exposure. Test seams
 * are injected only at construction of the isolated extension implementation. */
export async function encodeVerifiedCapture(png:VerifiedPng,format:CaptureFormat='png',quality?:number,
  encoder:Encoder=encode,decoder:Decoder=decode):Promise<EncodedCapture>{
  if(!['png','jpeg','webp'].includes(format))invalid('INVALID_INPUT','Unknown capture format.');
  if(format==='png'){
    if(quality!==undefined)invalid('INVALID_INPUT','PNG has no lossy quality parameter.');
    return {content:png.content,sha256:png.sha256,byteLength:png.length,width:png.width,height:png.height};
  }
  const q=quality??0.8;
  if(!Number.isFinite(q)||q<0.1||q>1)invalid('INVALID_INPUT','Capture quality outside 0.1–1.');
  const mime:LossyMime=format==='jpeg'?'image/jpeg':'image/webp';
  let blob:Blob;
  try{blob=await encoder(base64ToBytes(png.content[0].data),png.width,png.height,mime,q);}
  catch(e){if(e instanceof BrowserError)throw e;return invalid('UNSUPPORTED_INTERFACE','Firefox could not encode the requested capture format.');}
  if(blob.type!==mime)invalid('UNSUPPORTED_INTERFACE','Firefox substituted a different image format.');
  if(blob.size<1||blob.size>1024*1024)invalid('LIMIT_EXCEEDED','Encoded capture exceeds the 1 MiB budget.');
  const bytes=new Uint8Array(await blob.arrayBuffer());
  if(bytes.length!==blob.size||!signature(bytes,mime))invalid('INVALID_IMAGE','Encoded capture MIME or integrity is invalid.');
  let dimensions:{width:number;height:number};
  try{dimensions=await decoder(blob);}catch{return invalid('INVALID_IMAGE','Firefox could not decode the converted capture.');}
  if(dimensions.width!==png.width||dimensions.height!==png.height)
    invalid('INVALID_IMAGE','Converted capture dimensions differ from verified pixels.');
  return {content:[{type:'image',mimeType:mime,data:bytesToBase64(bytes)}],
    sha256:await digest(bytes),byteLength:bytes.length,width:png.width,height:png.height};
}
