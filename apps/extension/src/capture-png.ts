import { BrowserError, base64ToBytes, bytesToBase64, digest } from "../../userscript/src/native-types.js";

/** Only actual Firefox captureTab pixels are accepted. No DOM rendering,
 * arbitrary data URLs, image paths, editor screenshots or gallery storage.
 */
const MAGIC = [137,80,78,71,13,10,26,10] as const;
const MAX_BYTES = 1024 * 1024;
const MAX_DIMENSION = 2048;
function invalid(message: string, code="INVALID_IMAGE"): never {
  throw new BrowserError(code,message,"Discard these pixels; inspect the original operation before capturing again.");
}
function u32(bytes: Uint8Array,at: number): number {
  return ((bytes[at]! * 0x1000000) + (bytes[at+1]! << 16) +
    (bytes[at+2]! << 8) + bytes[at+3]!) >>> 0;
}
function crc32(bytes: Uint8Array,start:number,end:number):number {
  let crc=0xffffffff;
  for(let i=start;i<end;i++){
    crc^=bytes[i]!;
    for(let bit=0;bit<8;bit++)crc=crc&1 ? (crc>>>1)^0xedb88320 : crc>>>1;
  }
  return (crc^0xffffffff)>>>0;
}
export interface VerifiedPng {
  width: number;
  height: number;
  length: number;
  sha256: string;
  /** Exactly one standard MCP image block. Never include in diagnostics. */
  content: [{ type: "image"; mimeType: "image/png"; data: string }];
}
/** A real browser decoder must validate PNG compressed pixels, not merely
 * the PNG header and CRC. No default mock or decode bypass is permitted.
 */
export type PngPixelDecoder=(bytes:Uint8Array)=>Promise<{width:number;height:number}>;
export async function decodePngInFirefox(bytes:Uint8Array):Promise<{width:number;height:number}>{
  if(typeof createImageBitmap!=="function")
    invalid("Firefox pixel decoder is not available.","UNSUPPORTED_INTERFACE");
  let bitmap:ImageBitmap;
  try {
    bitmap=await createImageBitmap(new Blob([new Uint8Array(bytes)],{type:"image/png"}));
  } catch { return invalid("Firefox could not decode PNG pixels."); }
  try { return {width:bitmap.width,height:bitmap.height}; }
  finally { bitmap.close(); }
}
export interface ExpectedPixelRectangle {
  width: number;
  height: number;
  maxDimension?: 1024 | 2048;
}
export async function verifyCapturedPng(dataUrl: unknown,
  expected: ExpectedPixelRectangle, decode:PngPixelDecoder): Promise<VerifiedPng> {
  if(typeof decode!=="function")invalid("A trusted browser pixel decoder is required.","UNSUPPORTED_INTERFACE");
  if(typeof dataUrl!=="string" || !dataUrl.startsWith("data:image/png;base64,"))
    invalid("Firefox did not return a PNG pixel data URL.");
  const encoded=dataUrl.slice("data:image/png;base64,".length);
  if(encoded.length===0 || encoded.length>Math.ceil(MAX_BYTES/3)*4 ||
      encoded.length%4!==0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(encoded))
    invalid("PNG capture exceeds size bound or contains invalid base64.","LIMIT_EXCEEDED");
  let bytes:Uint8Array;
  try { bytes=base64ToBytes(encoded); }
  catch { return invalid("Malformed browser screenshot base64."); }
  if(bytes.length<57 || bytes.length>MAX_BYTES || MAGIC.some((b,i)=>bytes[i]!==b) ||
      bytesToBase64(bytes)!==encoded)
    invalid("PNG signature, byte length or canonical base64 is invalid.");
  let offset=8,first=true,sawData=false,sawEnd=false;
  let width=0,height=0;
  while(offset<bytes.length){
    if(offset+12>bytes.length)invalid("Truncated PNG chunk header.");
    const length=u32(bytes,offset),dataStart=offset+8;
    const dataEnd=dataStart+length;
    if(length>MAX_BYTES || dataEnd+4>bytes.length || dataEnd<dataStart)
      invalid("Truncated or oversized PNG chunk.");
    const type=String.fromCharCode(...bytes.subarray(offset+4,offset+8));
    if(!/^[A-Za-z]{4}$/.test(type))
      invalid("PNG chunk type is invalid.");
    if(crc32(bytes,offset+4,dataEnd)!==u32(bytes,dataEnd))
      invalid("PNG chunk checksum mismatch.");
    if(first){
      if(type!=="IHDR"||length!==13)invalid("PNG must start with one IHDR chunk.");
      width=u32(bytes,dataStart);height=u32(bytes,dataStart+4);
      const depth=bytes[dataStart+8]!,color=bytes[dataStart+9]!;
      const compression=bytes[dataStart+10]!,filter=bytes[dataStart+11]!,
        interlace=bytes[dataStart+12]!;
      if(![1,2,4,8,16].includes(depth)||![0,2,3,4,6].includes(color)||
          compression!==0||filter!==0||![0,1].includes(interlace))
        invalid("Unsupported PNG structure.");
      if(width<1||height<1||width>MAX_DIMENSION||height>MAX_DIMENSION)
        invalid("PNG dimensions exceed permitted preview bounds.","LIMIT_EXCEEDED");
      first=false;
    }else if(type==="IHDR")invalid("PNG contains duplicate IHDR.");
    if(type==="IDAT")sawData=true;
    if(type==="IEND"){
      if(length!==0||!sawData||dataEnd+4!==bytes.length)
        invalid("PNG terminator or image payload is invalid.");
      sawEnd=true;
    }
    offset=dataEnd+4;
    if(sawEnd)break;
  }
  if(!sawEnd||offset!==bytes.length||!Number.isFinite(expected.width)||
      !Number.isFinite(expected.height)||expected.width<=0||expected.height<=0)
    invalid("PNG image is incomplete or rectangle is invalid.");
  const max=expected.maxDimension??1024;
  if(width>max||height>max||expected.width>max||expected.height>max)
    invalid("PNG preview dimensions exceed requested output size.","LIMIT_EXCEEDED");
  // Firefox rasterizes fractional CSS coordinates to integer pixels. Only
  // rounding by <=1 pixel is accepted; no silent scaling or wrong rectangle.
  if(Math.abs(width-expected.width)>1.01||Math.abs(height-expected.height)>1.01)
    invalid("PNG dimensions do not match the authorized CSS rectangle.");
  let pixels:{width:number;height:number};
  try { pixels=await decode(bytes); }
  catch { return invalid("Firefox PNG pixel decoder rejected screenshot content."); }
  if(!pixels || pixels.width!==width || pixels.height!==height)
    invalid("Decoded pixels disagree with PNG dimensions.");
  return {width,height,length:bytes.length,sha256:await digest(bytes),
    content:[{type:"image",mimeType:"image/png",data:encoded}]};
}
