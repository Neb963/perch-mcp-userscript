import { issuedAt, maxFutureOperationMs, maxNewOperationAgeMs } from '../../../packages/contracts/src/operations-v2.js';
import { ApiError, canonical } from './common.js';
import type { SqlRecords } from './sql.js';
import { digestVersion } from '../../../packages/contracts/src/canonical-operation.js';

const terminalPhases=['SUCCEEDED','REJECTED','CANCELLED','PARTIAL','UNKNOWN'] as const;
type TerminalPhase=typeof terminalPhases[number];
const terminalEffects=['NONE','KNOWN','PARTIAL','UNKNOWN'] as const;
export type RetiredReceipt={phase:TerminalPhase;effectState:typeof terminalEffects[number]};
export interface OperationKeyRow { operationId: string; digest: string; canonicalDigest: string|null; terminalReceipt?:RetiredReceipt }
interface ExpiringRow { operationId:string; scope:string; key:string }
const table = 'operation_key_v2';
function verifiedReceipt(receipt:RetiredReceipt):RetiredReceipt {
  if(!receipt||!terminalPhases.includes(receipt.phase)||!terminalEffects.includes(receipt.effectState))
    throw new Error('SQLITE_RECORD_CORRUPT');
  const effect=receipt.phase==='PARTIAL'?'PARTIAL':receipt.phase==='UNKNOWN'?'UNKNOWN':
    receipt.phase==='SUCCEEDED'&&receipt.effectState==='KNOWN'?'KNOWN':'NONE';
  if(receipt.effectState!==effect)throw new Error('SQLITE_RECORD_CORRUPT');
  return receipt;
}
export function keyScope(connectorId: string, grantId: string, target: string): string {
  return canonical([connectorId, grantId, target]);
}
export class OperationKeys {
  constructor(private db: SqlRecords) {
    db.transaction(()=>{
      db.query(`CREATE TABLE IF NOT EXISTS ${table} (
        scope TEXT NOT NULL, key TEXT NOT NULL, digest TEXT NOT NULL, canonicalDigest TEXT,
        operationId TEXT NOT NULL, retainUntil INTEGER NOT NULL,
        PRIMARY KEY (scope, key)) WITHOUT ROWID`);
      db.query(`CREATE INDEX IF NOT EXISTS operation_key_due_v2 ON ${table}(retainUntil, scope, key)`);
      const columns=new Set(db.query<{name:string}>(`SELECT name FROM pragma_table_info('${table}')`).map(column=>column.name));
      if(!columns.has('canonicalDigest'))
        db.query(`ALTER TABLE ${table} ADD COLUMN canonicalDigest TEXT`);
      if(!columns.has('terminalReceipt'))db.query(`ALTER TABLE ${table} ADD COLUMN terminalReceipt TEXT`);
    });
  }
  get(scope: string, key: string): OperationKeyRow | undefined {
    issuedAt(key);
    const row=this.db.query<{operationId:string;digest:string;canonicalDigest:string|null;terminalReceipt:string|null}>(
      `SELECT operationId,digest,canonicalDigest,terminalReceipt FROM ${table} WHERE scope=? AND key=?`, scope, key)[0];
    if(row){
      try {
        digestVersion(row.digest);
        if(row.canonicalDigest!==null&&digestVersion(row.canonicalDigest)!==2)throw Error('digest version');
        const {terminalReceipt,...identity}=row;
        if(terminalReceipt===null)return identity;
        return {...identity,terminalReceipt:verifiedReceipt(JSON.parse(terminalReceipt) as RetiredReceipt)};
      }
      catch { throw new Error('SQLITE_RECORD_CORRUPT'); }
    }
  }
  rememberTerminal(scope:string,key:string,operationId:string,receipt:RetiredReceipt):void {
    if(!this.db.inTransaction)throw new Error('Operation retirement must commit with its exact key receipt.');
    verifiedReceipt(receipt);
    const known=this.get(scope,key);
    if(!known)return;
    if(known.operationId!==operationId||known.terminalReceipt&&canonical(known.terminalReceipt)!==canonical(receipt))
      throw new Error('SQLITE_OPERATION_CONFLICT');
    if(!known.terminalReceipt)
      this.db.query(`UPDATE ${table} SET terminalReceipt=? WHERE scope=? AND key=? AND operationId=?`,
        JSON.stringify(receipt),scope,key,operationId);
  }
  add(scope: string, key: string, operationDigest: string, operationId: string, at: number, canonicalDigest?:string): void {
    if (!this.db.inTransaction) throw new Error('Operation key must commit with admission.');
    const timestamp = issuedAt(key);
    if (timestamp < at - maxNewOperationAgeMs || timestamp > at + maxFutureOperationMs)
      throw new ApiError('OPERATION_KEY_EXPIRED', 'Unseen operationKey is outside the admission window.', 409);
    this.db.query(`INSERT INTO ${table}(scope,key,digest,canonicalDigest,operationId,retainUntil) VALUES(?,?,?,?,?,?)`,
      scope, key, operationDigest, canonicalDigest??null, operationId, at + 7 * 86_400_000);
  }
  nextDue(): number | undefined {
    return this.db.query<{retainUntil: number}>(
      `SELECT retainUntil FROM ${table} ORDER BY retainUntil LIMIT 1`)[0]?.retainUntil;
  }
  maintain(now: number, retained: (operationId: string) => boolean): void {
    const rows = this.db.query<ExpiringRow & Record<string, string>>(
      `SELECT scope,key,operationId FROM ${table} WHERE retainUntil<=? ORDER BY retainUntil LIMIT 32`, now);
    for (const row of rows) {
      if (retained(row.operationId))
        this.db.query(`UPDATE ${table} SET retainUntil=? WHERE scope=? AND key=?`, now + 86_400_000, row.scope, row.key);
      else this.db.query(`DELETE FROM ${table} WHERE scope=? AND key=?`, row.scope, row.key);
    }
  }
}
