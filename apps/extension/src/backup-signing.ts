import {BrowserError,base64ToBytes,bytesToBase64,utf8,type KeyValueStore} from './native-types.js';

export interface BackupProof {
  signature?:string;
  valid?:boolean;
}
export async function backupSigningProof(store:KeyValueStore, key:string, checksum:string, signature?:string,create=true):Promise<BackupProof> {
  if(!/^[a-f0-9]{64}$/.test(checksum))throw new BrowserError('INVALID_INPUT','Invalid source archive digest.');
  let encoded=await store.get<string>(key);
  if(encoded===undefined&&signature===undefined&&create){
    if(!store.setIfAbsent)throw new BrowserError('STORAGE_UNSUPPORTED','Atomic backup key creation is unavailable.');
    const candidate=bytesToBase64(crypto.getRandomValues(new Uint8Array(32)));
    await store.setIfAbsent(key,candidate);
    encoded=await store.get<string>(key);
  }
  if(encoded===undefined)return {valid:false};
  if(typeof encoded!=='string'||encoded.length!==44)
    throw new BrowserError('STORAGE_CORRUPT','Local backup signing key is malformed.');
  const bytes=base64ToBytes(encoded);
  if(bytes.length!==32||bytesToBase64(bytes)!==encoded)
    throw new BrowserError('STORAGE_CORRUPT','Local backup signing key is malformed.');
  const imported=await crypto.subtle.importKey('raw',new Uint8Array(bytes),{name:'HMAC',hash:'SHA-256'},false,
    signature===undefined?['sign']:['verify']);
  if(signature===undefined)
    return {signature:bytesToBase64(new Uint8Array(await crypto.subtle.sign('HMAC',imported,utf8.encode(checksum))))};
  const proof=base64ToBytes(signature);
  return {valid:proof.length===32&&bytesToBase64(proof)===signature&&
    await crypto.subtle.verify('HMAC',imported,new Uint8Array(proof),utf8.encode(checksum))};
}
