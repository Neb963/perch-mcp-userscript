import { captureElapsedDeadline } from '../../../packages/contracts/src/canonical-operation.js';
import type { RootPublicationClaim, SegmentRequest, SegmentWindow } from '../../../packages/contracts/src/operations-v2.js';
import { BrowserError } from './native-types.js';

export interface ActiveSegmentPermit extends Readonly<SegmentWindow> {
  readonly identity?:Readonly<SegmentInvocationIdentity>;
  readonly captureSequence?:number;
  readonly prestageCompute?:true;
  readonly rootPublication?:RootPublicationClaim;
  assertCurrent(expectedKind?:SegmentRequest['kind']):void;
  consume(expectedKind?:SegmentRequest['kind']):void;
}

export interface SegmentInvocationIdentity extends SegmentRequest {
  operationId:string;
  target:string;
  workspaceId:string;
  connectorId:string;
  grantId:string;
  epoch:number;
  bindingRevision:number;
  actionIndex?:number;
  planDigest?:string;
}

/** Freeze the received window and spend this local permit at most once. */
export function retainSegmentPermit(window:SegmentWindow,assertOperation:()=>void,requestExpired:()=>boolean,
    options:{identity?:SegmentInvocationIdentity;captureSequence?:number;prestageCompute?:true;
      rootPublication?:RootPublicationClaim;onConsume?:()=>void} = {}):ActiveSegmentPermit {
  const {issuedAt,expiresAt}=window;
  const {onConsume,identity,...evidence}=options;
  const original=identity&&Object.freeze({...identity});
  const expired=captureElapsedDeadline(expiresAt);
  let consumed=false;
  const assertCurrent=(expectedKind?:SegmentRequest['kind'])=>{
    assertOperation();
    if(expired()||requestExpired())throw new BrowserError('TIMEOUT','The original segment permit expired.');
    if(expectedKind&&original&&original.kind!==expectedKind)
      throw new BrowserError('SCOPE_DENIED','The original segment does not authorize this invocation kind.');
  };
  return Object.freeze({issuedAt,expiresAt,...evidence,...(original?{identity:original}:{}),assertCurrent,consume(expectedKind?:SegmentRequest['kind']){
    assertCurrent(expectedKind);
    if(consumed)throw new BrowserError('CONFLICT','The original segment permit has already been used.');
    consumed=true;
    try{onConsume?.();}catch{ /* Diagnostics never change invocation authority. */ }
  }});
}
