import {BrowserError,utf8} from './native-types.js';

const MAX_BYTES=1024*1024;
const MAX_VALUES=16_384;

/** Preserve the original JSON data and order without evaluating accessors or
 * calling a page object's serialization hooks. JSON escaping retains UTF-16
 * code units that cannot be encoded as literal UTF-8. */
export function nativeManifestJson(value:unknown):string{
  const chunks:string[]=[];
  const parents=new Set<object>();
  let bytes=0,values=0;
  const bounded=()=>new BrowserError('LIMIT_EXCEEDED','The native manifest exceeds the local evidence limit.');
  const unsupported=()=>new BrowserError('UNSUPPORTED_INTERFACE','The native manifest is not a lossless JSON data value.');
  const append=(piece:string)=>{
    bytes+=utf8.encode(piece).length;
    if(bytes>MAX_BYTES)throw bounded();
    chunks.push(piece);
  };
  const quoted=(text:string)=>{
    if(text.length>MAX_BYTES-bytes)throw bounded();
    append(JSON.stringify(text));
  };
  const read=(item:unknown,depth:number):void=>{
    if(++values>MAX_VALUES||depth>32)throw bounded();
    if(item===null||typeof item==='boolean'){append(String(item));return;}
    if(typeof item==='string'){quoted(item);return;}
    if(typeof item==='number'&&Number.isFinite(item)){append(Object.is(item,-0)?'-0':String(item));return;}
    if(!item||typeof item!=='object'||parents.has(item))throw unsupported();
    parents.add(item);
    const array=Array.isArray(item);
    const prototype=Object.getPrototypeOf(item);
    if(!array&&prototype!==null&&Object.getPrototypeOf(prototype)!==null)throw unsupported();
    const keys=Reflect.ownKeys(item);
    if(keys.length>MAX_VALUES-values)throw bounded();
    if(array&&(item.length>MAX_VALUES-values||keys.length!==item.length+1||keys.at(-1)!=='length'))throw unsupported();
    append(array?'[':'{');
    let index=0;
    for(const key of keys){
      if(array&&key==='length')continue;
      const property=Object.getOwnPropertyDescriptor(item,key);
      if(typeof key!=='string'||!property||!property.enumerable||!Object.hasOwn(property,'value')||
          array&&key!==String(index))throw unsupported();
      if(index++>0)append(',');
      if(!array){quoted(key);append(':');}
      read(property.value,depth+1);
    }
    append(array?']':'}');
    parents.delete(item);
  };
  read(value,0);
  return chunks.join('');
}
