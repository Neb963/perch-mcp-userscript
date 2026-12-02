import {ToolError} from './errors.js';

export type CaptureImageMime='image/png'|'image/jpeg'|'image/webp';
export interface ImageDimensions{width:number;height:number}
const MAX_BYTES=1024*1024,MAX_DIMENSION=2048;
const bad=():never=>{throw new ToolError('INVALID_IMAGE','Capture image structure, MIME or dimensions are invalid.');};
const text=(b:Uint8Array,o:number,n:number)=>String.fromCharCode(...b.subarray(o,o+n));
function checked(w:number,h:number):ImageDimensions{
  if(!Number.isSafeInteger(w)||!Number.isSafeInteger(h)||w<1||h<1||w>MAX_DIMENSION||h>MAX_DIMENSION)bad();
  return {width:w,height:h};
}
function crc32(b:Uint8Array,from:number,to:number):number{
  let crc=0xffffffff;
  for(let i=from;i<to;i++){
    crc^=b[i]!;
    for(let bit=0;bit<8;bit++)crc=crc&1?(crc>>>1)^0xedb88320:crc>>>1;
  }
  return (crc^0xffffffff)>>>0;
}
function png(b:Uint8Array,v:DataView):ImageDimensions{
  if(b.length<57||![137,80,78,71,13,10,26,10].every((x,i)=>b[i]===x))bad();
  let o=8,dimensions:ImageDimensions|undefined,sawData=false;
  while(o+12<=b.length){
    const n=v.getUint32(o),end=o+8+n,type=text(b,o+4,4);
    if(end+4>b.length||!/^[A-Za-z]{4}$/.test(type)||crc32(b,o+4,end)!==v.getUint32(end))bad();
    if(!dimensions){
      if(type!=='IHDR'||n!==13)bad();
      dimensions=checked(v.getUint32(o+8),v.getUint32(o+12));
      const depth=b[o+16]!,color=b[o+17]!;
      const depths:Record<number,number[]>={0:[1,2,4,8,16],2:[8,16],3:[1,2,4,8],4:[8,16],6:[8,16]};
      if(!depths[color]?.includes(depth)||b[o+18]!==0||b[o+19]!==0||![0,1].includes(b[o+20]!))bad();
    }else if(type==='IHDR')bad();
    if(type==='IDAT'&&n>0)sawData=true;
    if(type==='IEND'){
      if(n!==0||!sawData||end+4!==b.length)bad();
      return dimensions;
    }
    o=end+4;
  }
  return bad();
}
function jpeg(b:Uint8Array,v:DataView):ImageDimensions{
  if(b.length<16||b[0]!==255||b[1]!==216)bad();
  let o=2,dimensions:ImageDimensions|undefined,inScan=false,sawScan=false;
  while(o<b.length){
    if(inScan){
      if(b[o++]!==255)continue;
      while(o<b.length&&b[o]===255)o++;
      if(o>=b.length)bad();
      const marker=b[o]!;
      if(marker===0||marker>=208&&marker<=215){o++;continue;}
      // Reprocess the marker outside entropy-coded scan data.
      o--;inScan=false;
    }
    if(b[o++]!==255)bad();
    while(o<b.length&&b[o]===255)o++;
    if(o>=b.length)bad();
    const marker=b[o++]!;
    if(marker===217){
      if(!dimensions||!sawScan||o!==b.length)bad();
      return dimensions!;
    }
    if(marker===0||marker===216||marker>=208&&marker<=215||o+2>b.length)bad();
    const n=v.getUint16(o),end=o+n;
    if(n<2||end>b.length)bad();
    // Native canvas emits single-frame baseline/progressive JPEG. Refuse
    // arithmetic, hierarchical, lossless and multi-frame representations.
    if([192,193,194].includes(marker)){
      if(dimensions||n<11||b[o+2]!==8)bad();
      const components=b[o+7]!;
      if(![1,3].includes(components)||n!==8+3*components)bad();
      dimensions=checked(v.getUint16(o+5),v.getUint16(o+3));
    }else if(marker>=192&&marker<=207&&![196,204].includes(marker))bad();
    if(marker===218){
      if(!dimensions||n<6||n!==6+2*b[o+2]!)bad();
      inScan=true;sawScan=true;
    }
    o=end;
  }
  return bad();
}
function webp(b:Uint8Array,v:DataView):ImageDimensions{
  if(b.length<20||text(b,0,4)!=='RIFF'||text(b,8,4)!=='WEBP'||v.getUint32(4,true)!==b.length-8)bad();
  let o=12,dimensions:ImageDimensions|undefined,extended:ImageDimensions|undefined;
  const u24=(p:number)=>b[p]!|(b[p+1]!<<8)|(b[p+2]!<<16);
  while(o+8<=b.length){
    const type=text(b,o,4),n=v.getUint32(o+4,true),start=o+8,end=start+n,padded=end+(n&1);
    if(padded>b.length||(n&1)&&b[end]!==0)bad();
    if(type==='VP8X'){
      if(o!==12||extended||n!==10||(b[start]!&0xc3)!==0||
        b[start+1]!==0||b[start+2]!==0||b[start+3]!==0)bad();
      extended=checked(1+u24(start+4),1+u24(start+7));
    }else if(type==='VP8 '){
      if(dimensions||n<10||(b[start]!&1)!==0||b[start+3]!==157||b[start+4]!==1||b[start+5]!==42)bad();
      dimensions=checked(v.getUint16(start+6,true)&0x3fff,v.getUint16(start+8,true)&0x3fff);
    }else if(type==='VP8L'){
      if(dimensions||n<5||b[start]!==47)bad();
      const bits=v.getUint32(start+1,true);
      if((bits>>>29)!==0)bad();
      dimensions=checked((bits&0x3fff)+1,((bits>>>14)&0x3fff)+1);
    }else if(!['ALPH','ICCP','EXIF','XMP '].includes(type)||!extended)bad();
    o=padded;
  }
  if(o!==b.length||!dimensions||extended&&
    (extended.width!==dimensions.width||extended.height!==dimensions.height))bad();
  return dimensions!;
}
/** Bounded structural verification at the independent gateway boundary.
 * Full codec decode is required in the isolated Firefox content controller
 * before transfer; this verifier checks the immutable encoded representation
 * and exact decoded-dimension claim, without allocating decoded pixel buffers.
 * Historical media readers retain their previous signature-only semantics. */
export function inspectCaptureImage(bytes:Uint8Array,mime:unknown):ImageDimensions{
  if(bytes.length<1||bytes.length>MAX_BYTES)bad();
  const view=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);
  if(mime==='image/png')return png(bytes,view);
  if(mime==='image/jpeg')return jpeg(bytes,view);
  if(mime==='image/webp')return webp(bytes,view);
  return bad();
}
