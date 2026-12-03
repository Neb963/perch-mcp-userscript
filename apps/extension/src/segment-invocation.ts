import { captureElapsedDeadline } from '../../../packages/contracts/src/canonical-operation.js';
import type { RootPublicationClaim, SegmentWindow } from '../../../packages/contracts/src/operations-v2.js';
import { BrowserError } from './native-types.js';

export interface ActiveSegmentPermit extends Readonly<SegmentWindow> {
  readonly captureSequence?:number;
  readonly prestageCompute?:true;
  readonly rootPublication?:RootPublicationClaim;
  assertCurrent():void;
  consume():void;
}

/** Freeze the received window and spend this local permit at most once. */
export function retainSegmentPermit(window:SegmentWindow,assertOperation:()=>void,requestExpired:()=>boolean,
    options:{captureSequence?:number;prestageCompute?:true;rootPublication?:RootPublicationClaim} = {}):ActiveSegmentPermit {
  const {issuedAt,expiresAt}=window;
  const expired=captureElapsedDeadline(expiresAt);
  let consumed=false;
  const assertCurrent=()=>{
    assertOperation();
    if(expired()||requestExpired())throw new BrowserError('TIMEOUT','The original segment permit expired.');
  };
  return Object.freeze({issuedAt,expiresAt,...options,assertCurrent,consume(){
    assertCurrent();
    if(consumed)throw new BrowserError('CONFLICT','The original segment permit has already been used.');
    consumed=true;
  }});
}
