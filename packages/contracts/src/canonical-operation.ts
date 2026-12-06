/** Version 1 is the deployed, locale-sensitive receipt format. Keep it for
 * existing digests and compatibility fields until their readers retire. */
export function legacyOperationJson(value: unknown): string {
  if(Array.isArray(value))return '['+value.map(legacyOperationJson).join(',')+']';
  if(value!==null&&typeof value==='object')return '{'+Object.entries(value)
    .sort(([a],[b])=>a.localeCompare(b))
    .map(([key, item])=>JSON.stringify(key)+':'+legacyOperationJson(item)).join(',')+'}';
  return JSON.stringify(value)??'null';
}

const utf8 = new TextEncoder();
export const canonicalOperationVersion = 2;
export const versionedOperationDigest = /^v2:[a-f0-9]{64}$/;
const legacyDigest = /^[a-f0-9]{64}$/;
export function digestVersion(digest:string):1|2 {
  if(versionedOperationDigest.test(digest))return 2;
  if(legacyDigest.test(digest))return 1;
  throw new TypeError('Unsupported operation digest format');
}
export function isWellFormedUnicode(value:string):boolean {
  return !/[\uD800-\uDFFF]/u.test(value);
}
function wellFormed(value: string): string {
  if(!isWellFormedUnicode(value))throw new TypeError('Malformed operation Unicode');
  return value;
}
function compareBytes(a: Uint8Array, b: Uint8Array): number {
  for(let i=0;i<Math.min(a.length,b.length);i++)if(a[i]!==b[i])return a[i]!-b[i]!;
  return a.length-b.length;
}

/** Ordinary JSON objects may cross an IndexedDB or isolated-script realm.
 * A realm's intrinsic Object.prototype is itself a null-prototype object
 * with the native Object constructor pointing back to that exact prototype.
 * Do not accept custom class instances or arbitrary prototype chains. */
const nativeObjectSource=Function.prototype.toString.call(Object);
function isPlainJsonObject(input:object):boolean {
  const prototype=Object.getPrototypeOf(input);
  if(prototype===null||prototype===Object.prototype)return true;
  if(Object.getPrototypeOf(prototype)!==null)return false;
  const constructor=Object.getOwnPropertyDescriptor(prototype,'constructor')?.value;
  return typeof constructor==='function'&&
    Object.getOwnPropertyDescriptor(constructor,'prototype')?.value===prototype&&
    Function.prototype.toString.call(constructor)===nativeObjectSource;
}

/** Version 2 canonical operation JSON. Object keys sort by unsigned UTF-8
 * bytes. JSON quoting and ECMAScript finite-number serialization apply;
 * negative zero serializes to zero. Unicode normalization is intentionally
 * absent so distinct stored strings stay distinct. Only JSON values pass.
 */
export function canonicalOperationJson(value: unknown): string {
  const active=new Set<object>();
  const encode=(input:unknown):string=>{
    if(input===null||typeof input==='boolean')return JSON.stringify(input);
    if(typeof input==='string')return JSON.stringify(wellFormed(input));
    if(typeof input==='number'){
      if(!Number.isFinite(input))throw new TypeError('Non-finite operation number');
      return JSON.stringify(input);
    }
    if(input===null||typeof input!=='object'||active.has(input))throw new TypeError('Unsupported operation JSON value');
    active.add(input);
    try {
      if(Array.isArray(input))return '['+Array.from(input,encode).join(',')+']';
      if(!isPlainJsonObject(input))
        throw new TypeError('Unsupported operation JSON object');
      const pairs=Object.entries(input).map(([key,item])=>({key,item,bytes:utf8.encode(wellFormed(key))}));
      pairs.sort((a,b)=>compareBytes(a.bytes,b.bytes));
      return '{'+pairs.map(({key,item})=>JSON.stringify(key)+':'+encode(item)).join(',')+'}';
    } finally { active.delete(input); }
  };
  return encode(value);
}

/** Enforce both the original wall deadline and the elapsed budget captured on entry. */
export function captureElapsedBudget(expiresAt:number,wall=Date.now(),elapsed=performance.now()):()=>number {
  let budget=expiresAt-wall;
  let expired=!Number.isSafeInteger(expiresAt)||budget<=0;
  return ()=>{
    if(expired)return 0;
    const spent=performance.now()-elapsed;
    budget=Math.min(budget,expiresAt-Date.now()+spent);
    const left=Math.floor(budget-spent);
    expired=left<=0;
    return expired?0:left;
  };
}
export function captureElapsedDeadline(expiresAt:number,wall=Date.now(),elapsed=performance.now()):()=>boolean {
  const remaining=captureElapsedBudget(expiresAt,wall,elapsed);
  return ()=>remaining()===0;
}
