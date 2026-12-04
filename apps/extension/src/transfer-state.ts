import { captureElapsedBudget } from '../../../packages/contracts/src/canonical-operation.js';
import type { TransactionFence } from './local-authority.js';
import { BrowserError, canonicalPath, utf8 } from './native-types.js';

export function transferDeadlineFence(expiresAt:number,wall=Date.now(),elapsed=performance.now()):TransactionFence {
  const remaining=captureElapsedBudget(expiresAt,wall,elapsed);
  const check=()=>{
    if(!remaining())throw new BrowserError('RESULT_EXPIRED','The original transfer stage expired.');
  };
  return {check,watch(abort){
    check();
    let timer:ReturnType<typeof setTimeout>;
    const expire=()=>{
      const left=remaining();
      if(left)timer=setTimeout(expire,left);
      else abort();
    };
    timer=setTimeout(expire,remaining());
    return ()=>clearTimeout(timer);
  }};
}

export interface TransferPublication {
  id:string;
  fence:TransactionFence;
}

type Preconditions = {expectedSourceRevision?:string; expectedLocalRevision?:string};
interface FileCondition {ifSha256?:string; ifAbsent?:true}
export type TransferState = 'OPEN' | 'VERIFYING' | 'DISPATCHED' | 'COMMITTED' | 'REJECTED' | 'HOLD' | 'ABORTED';
export interface TransferOperation {
  operationId: string;
  operationKey: string | null;
}
export interface Transfer extends Preconditions, FileCondition {
  version?: 2;
  transitionId?: string;
  target: string;
  grantId: string;
  path: string;
  encoding: 'utf8' | 'base64';
  totalBytes: number;
  sha256: string;
  expiresAt: number;
  cursor: number;
  state: TransferState | 'COMMITTING';
  chunks: {offset: number; bytes: number; sha256: string}[];
  retainUntil?: number;
  retentionSettled?: boolean;
  start?: TransferOperation & {digest: string};
  commit?: TransferOperation;
  result?: Record<string, unknown>;
  rejection?: {code: string; message: string};
}

const transferStates: ReadonlySet<string> = new Set<TransferState | 'COMMITTING'>(
  ['OPEN', 'VERIFYING', 'DISPATCHED', 'COMMITTED', 'REJECTED', 'HOLD', 'ABORTED', 'COMMITTING']);
export const maxFileBytes = 16 * 1024 * 1024;
export const chunkBytes = 192 * 1024;

const stringByteLength=(value:unknown)=>utf8.encode(JSON.stringify(value)).length;
/** A terminal success is evidence only for the exact retained transfer,
 * original commit intent and one declared destination. Do not convert a
 * contradictory receipt into a successful replay or deletion authority. */
export function transferState(stage: Transfer, transferId:string): TransferState {
  if(stage.state==='COMMITTING')return 'HOLD';
  if(stage.state==='COMMITTED'){
    const receipt=stage.result,commit=stage.commit;
    if(!commit||typeof commit.operationId!=='string'||!/^[A-Za-z0-9_-]{1,128}$/.test(commit.operationId)||
      !(commit.operationKey===null||typeof commit.operationKey==='string')||
      receipt?.status!=='SUCCEEDED'||receipt.transferId!==transferId||
      receipt.commitOperationId!==commit.operationId||receipt.commitOperationKey!==commit.operationKey||
      !Array.isArray(receipt.committed)||receipt.committed.length!==1||receipt.committed[0]!==stage.path)
      return 'HOLD';
  }
  return stage.state;
}

export function checkTransfer(stage: Transfer | undefined): Transfer {
  if (!stage || (stage.version !== undefined && stage.version !== 2) || !transferStates.has(stage.state) ||
      typeof stage.target !== 'string' || typeof stage.grantId !== 'string' || typeof stage.path !== 'string' ||
      canonicalPath(stage.path) !== stage.path || stage.path.startsWith('imports/') ||
      !['utf8', 'base64'].includes(stage.encoding) || !/^[a-f0-9]{64}$/.test(stage.sha256) ||
      !Number.isSafeInteger(stage.totalBytes) || stage.totalBytes < 0 || stage.totalBytes > maxFileBytes ||
      !Number.isSafeInteger(stage.cursor) || stage.cursor < 0 || stage.cursor > stage.totalBytes ||
      !Number.isSafeInteger(stage.expiresAt) || stage.expiresAt < 0 || !Array.isArray(stage.chunks) ||
      stage.chunks.length > Math.ceil(maxFileBytes / chunkBytes))
    throw new BrowserError('STORAGE_CORRUPT', 'Transfer staging metadata is malformed.');
  if (stage.retainUntil !== undefined && (!Number.isSafeInteger(stage.retainUntil) || stage.retainUntil < stage.expiresAt))
    throw new BrowserError('STORAGE_CORRUPT', 'Transfer retention metadata is malformed.');
  if (stage.result !== undefined && (!stage.result || typeof stage.result !== 'object' || Array.isArray(stage.result) ||
      !['SUCCEEDED', 'PARTIAL', 'UNKNOWN'].includes(String(stage.result.status)) || stringByteLength(stage.result) > 16_384))
    throw new BrowserError('STORAGE_CORRUPT', 'Transfer receipt metadata is malformed.');
  let previousEnd = 0;
  for (const chunk of stage.chunks) {
    if (!chunk || !Number.isSafeInteger(chunk.offset) || chunk.offset < 0 || chunk.offset % chunkBytes !== 0 ||
        !Number.isSafeInteger(chunk.bytes) || chunk.bytes < 1 || chunk.bytes > chunkBytes ||
        chunk.offset < previousEnd || chunk.offset + chunk.bytes > stage.cursor ||
        chunk.bytes !== Math.min(chunkBytes, stage.totalBytes - chunk.offset) || !/^[a-f0-9]{64}$/.test(chunk.sha256))
      throw new BrowserError('STORAGE_CORRUPT', 'Transfer staging chunk reference is malformed.');
    previousEnd = chunk.offset + chunk.bytes;
  }
  return stage;
}


/** Active OPEN stages must have an exact contiguous acknowledged prefix.
 * Expired/closed records may have been partially collected; never use them
 * to authorize new chunks or a publication. */
export function assertOpenTransferPrefix(stage: Transfer): void {
  if(stage.state!=='OPEN'||stage.expiresAt<=Date.now())return;
  let offset=0;
  for(const chunk of stage.chunks){
    if(chunk.offset!==offset)throw new BrowserError('STORAGE_CORRUPT','Transfer acknowledged prefix has a gap.');
    offset+=chunk.bytes;
  }
  if(offset!==stage.cursor)throw new BrowserError('STORAGE_CORRUPT','Transfer acknowledged cursor differs from its chunk references.');
}
