import { issuedAt, maxFutureOperationMs, maxNewOperationAgeMs } from '../../../packages/contracts/src/operations-v2.js';
import { ApiError, canonical } from './common.js';
import type { SqlRecords } from './sql.js';
import { digestVersion } from '../../../packages/contracts/src/canonical-operation.js';

export interface OperationKeyRow { operationId: string; digest: string; canonicalDigest: string|null }
interface ExpiringRow { operationId:string; scope:string; key:string }
const table = 'operation_key_v2';
export function keyScope(connectorId: string, grantId: string, target: string): string {
  return canonical([connectorId, grantId, target]);
}
export class OperationKeys {
  constructor(private db: SqlRecords, mode: 'open' | 'create' = 'open') {
    db.transaction(()=>{
      db.query(`CREATE TABLE ${mode==='open'?'IF NOT EXISTS ':''}${table} (
        scope TEXT NOT NULL, key TEXT NOT NULL, digest TEXT NOT NULL, canonicalDigest TEXT,
        operationId TEXT NOT NULL, retainUntil INTEGER NOT NULL,
        PRIMARY KEY (scope, key)) WITHOUT ROWID`);
      db.query(`CREATE INDEX IF NOT EXISTS operation_key_due_v2 ON ${table}(retainUntil, scope, key)`);
      if(mode==='open'&&!db.query(`SELECT name FROM pragma_table_info('${table}') WHERE name='canonicalDigest'`).length)
        db.query(`ALTER TABLE ${table} ADD COLUMN canonicalDigest TEXT`);
    });
  }
  get(scope: string, key: string): OperationKeyRow | undefined {
    issuedAt(key);
    const row=this.db.query<{operationId:string;digest:string;canonicalDigest:string|null}>(
      `SELECT operationId,digest,canonicalDigest FROM ${table} WHERE scope=? AND key=?`, scope, key)[0];
    if(row){
      try {
        digestVersion(row.digest);
        if(row.canonicalDigest!==null&&digestVersion(row.canonicalDigest)!==2)throw Error('digest version');
      }
      catch { throw new Error('SQLITE_RECORD_CORRUPT'); }
    }
    return row;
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
