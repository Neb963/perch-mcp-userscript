import { createHash } from 'node:crypto';
import { SqlRecords } from './sql.js';
import { TERMINAL_NOTICE_BYTES } from './operation-limits.js';

const NOTICE_PREFIX='terminal-notice/';
const maxDeltas=16_384;
const maxDeltaBytes=64*1024*1024;
// Each admitted terminal may create one base delta and one notice key. The
// receipt projection stores bounded identifiers, stamps and a reconciliation summary.
const stateTable='activity_capture_state_v3';
const snapshotTable='activity_capture_snapshot_v3';
const baseTable='activity_capture_base_v3';
const noticeTable='activity_capture_notice_v3';

type CaptureState = {round:number;active:number;untracked:number;overflow:number;entries:number;bytes:number;draining:number};
type SourcePart = {part:number;value:string};
export type BaseChange={kind:'append';key:string;value:Record<string,unknown>}|
  {kind:'resolve';key:string;value:unknown};
export class CorruptActivity extends Error {
  constructor(){super('SQLITE_RECORD_CORRUPT');}
}

/** Copy only changed source parts, retaining the exact input at a durable high-watermark. */
export class ActivitySourceCapture {
  constructor(private readonly db:SqlRecords) {
    if(db.query(`SELECT name FROM sqlite_master WHERE type='table' AND name='${stateTable}'`).length)return;
    db.transaction(()=>{
      db.query(`CREATE TABLE ${stateTable} (singleton INTEGER PRIMARY KEY CHECK(singleton=1),round INTEGER NOT NULL,
        active INTEGER NOT NULL,untracked INTEGER NOT NULL,overflow INTEGER NOT NULL,entries INTEGER NOT NULL,bytes INTEGER NOT NULL,
        draining INTEGER NOT NULL)`);
      db.query(`INSERT INTO ${stateTable} VALUES(1,0,0,0,0,0,0,0)`);
      db.query(`CREATE TABLE ${snapshotTable} (round INTEGER NOT NULL,key TEXT NOT NULL,part INTEGER NOT NULL,
        value TEXT,PRIMARY KEY(round,key,part)) WITHOUT ROWID`);
      db.query(`CREATE TABLE ${baseTable} (sequence INTEGER PRIMARY KEY,round INTEGER NOT NULL,
        kind TEXT NOT NULL,key TEXT NOT NULL, value TEXT NOT NULL,bytes INTEGER NOT NULL,digest TEXT NOT NULL)`);
      db.query(`CREATE INDEX ${baseTable}_round ON ${baseTable}(round,sequence)`);
      db.query(`CREATE TABLE ${noticeTable} (round INTEGER NOT NULL,key TEXT NOT NULL,version INTEGER NOT NULL,
        PRIMARY KEY(round,key)) WITHOUT ROWID`);
      const active=`(SELECT active FROM ${stateTable} WHERE singleton=1)=1`;
      const tracked=(row:string)=>`(${row}.key='activity' OR ${row}.key LIKE '${NOTICE_PREFIX}%')`;
      const snapshot=(row:string,value:string,predicate:string)=>`INSERT INTO ${snapshotTable}
        SELECT round,${row}.key,${row}.part,${value} FROM ${stateTable} WHERE singleton=1 AND (${predicate})
        ON CONFLICT(round,key,part) DO NOTHING;`;
      const changed=(row:string,predicate='1')=>`
        UPDATE ${stateTable} SET untracked=1 WHERE singleton=1 AND ${row}.key='activity' AND (${predicate});
        UPDATE ${stateTable} SET overflow=1 WHERE singleton=1 AND entries>=${maxDeltas}
          AND ${row}.key LIKE '${NOTICE_PREFIX}%' AND (${predicate})
          AND NOT EXISTS(SELECT 1 FROM ${noticeTable} WHERE round=${stateTable}.round AND key=${row}.key);
        UPDATE ${stateTable} SET entries=entries+1 WHERE singleton=1 AND overflow=0
          AND ${row}.key LIKE '${NOTICE_PREFIX}%' AND (${predicate})
          AND NOT EXISTS(SELECT 1 FROM ${noticeTable} WHERE round=${stateTable}.round AND key=${row}.key);
        INSERT INTO ${noticeTable} SELECT round,${row}.key,1 FROM ${stateTable}
          WHERE singleton=1 AND overflow=0 AND ${row}.key LIKE '${NOTICE_PREFIX}%' AND (${predicate})
          ON CONFLICT(round,key) DO UPDATE SET version=version+1;`;
      // Capture absent keys only after a real insert. UPSERT updates must retain OLD rather than an absence marker.
      db.query(`CREATE TRIGGER activity_capture_insert_v3 AFTER INSERT ON records WHEN ${active} AND ${tracked('NEW')}
        BEGIN ${snapshot('NEW','NULL','1')} ${changed('NEW')} END`);
      db.query(`CREATE TRIGGER activity_capture_delete_v3 BEFORE DELETE ON records WHEN ${active} AND ${tracked('OLD')}
        BEGIN ${snapshot('OLD','OLD.value','1')} ${changed('OLD')} END`);
      const keyMoved='NEW.key<>OLD.key OR NEW.part<>OLD.part';
      db.query(`CREATE TRIGGER activity_capture_update_v3 BEFORE UPDATE ON records
        WHEN ${active} AND (${tracked('OLD')} OR ${tracked('NEW')})
        BEGIN ${snapshot('OLD','OLD.value',tracked('OLD'))} ${changed('OLD')}
        ${snapshot('NEW','NULL',`${tracked('NEW')} AND (${keyMoved})`)} ${changed('NEW',keyMoved)} END`);
    });
  }

  state():CaptureState {
    const state=this.db.query<CaptureState>(`SELECT round,active,untracked,overflow,entries,bytes,draining FROM ${stateTable} WHERE singleton=1`)[0];
    if(!state||[state.round,state.entries,state.bytes].some(value=>!Number.isSafeInteger(value)||value<0)||
      [state.active,state.untracked,state.overflow,state.draining].some(value=>value!==0&&value!==1)||
      state.entries>maxDeltas||state.bytes>maxDeltaBytes)throw new CorruptActivity();
    return state;
  }

  begin():number {
    const round=this.state().round+1;
    if(!Number.isSafeInteger(round))throw new CorruptActivity();
    this.db.query(`UPDATE ${stateTable} SET round=?,active=1,untracked=0,overflow=0,entries=0,bytes=0,draining=0 WHERE singleton=1`,round);
    return round;
  }

  close():void {
    this.db.query(`UPDATE ${stateTable} SET active=0,draining=0 WHERE singleton=1`);
  }

  reserveForAdmittedCompletions(outstanding:(maximum:number)=>number):boolean {
    const state=this.state();
    if(!state.active||state.untracked||state.overflow)return true;
    if(state.draining)return false;
    const maximum=Math.min(Math.floor((maxDeltas-state.entries)/2),
      Math.floor((maxDeltaBytes-state.bytes)/TERMINAL_NOTICE_BYTES))-1;
    if(maximum>=0&&outstanding(maximum)<=maximum)return true;
    this.db.query(`UPDATE ${stateTable} SET draining=1 WHERE singleton=1`);
    return false;
  }

  reopenPrepared():void {
    this.db.query(`UPDATE ${stateTable} SET draining=0 WHERE singleton=1 AND entries=0 AND draining=1`);
  }

  recordBase(before:CaptureState,change:BaseChange):void {
    if(!before.active||before.untracked||before.overflow)return;
    const current=this.state();
    if(!current.active||current.overflow||current.round!==before.round)return;
    const value=JSON.stringify(change.value);
    const bytes=typeof value==='string'?new TextEncoder().encode(value).length:0;
    if(typeof value!=='string'||!bytes||current.entries>=maxDeltas||current.bytes+bytes>maxDeltaBytes){
      // Keep delivering terminal receipts through the legacy authority if the capture cannot be complete.
      this.db.query(`UPDATE ${stateTable} SET overflow=1 WHERE singleton=1`);
      return;
    }
    this.db.query(`INSERT INTO ${baseTable}(round,kind,key,value,bytes,digest) VALUES(?,?,?,?,?,?)`,
      current.round,change.kind,change.key,value,bytes,createHash('sha256').update(value).digest('hex'));
    this.db.query(`UPDATE ${stateTable} SET untracked=0,entries=entries+1,bytes=bytes+? WHERE singleton=1`,bytes);
  }

  sourceParts(round:number,key:string,first:number,limit:number):SourcePart[] {
    return this.db.query<SourcePart>(`SELECT part,value FROM (
      SELECT part,value FROM ${snapshotTable} WHERE round=? AND key=? AND part>=? AND value IS NOT NULL
      UNION ALL SELECT part,value FROM records WHERE key=? AND part>=?
        AND NOT EXISTS(SELECT 1 FROM ${snapshotTable} WHERE round=? AND key=records.key AND part=records.part)
      ) ORDER BY part LIMIT ?`,round,key,first,key,first,round,limit);
  }

  noticeKeys(round:number,cursor:string,limit:number):string[] {
    return this.db.query<{key:string}>(`SELECT DISTINCT key FROM (
      SELECT key FROM ${snapshotTable} WHERE round=? AND key>=? AND key<? AND key>? AND value IS NOT NULL
      UNION ALL SELECT key FROM records WHERE key>=? AND key<? AND key>?
        AND NOT EXISTS(SELECT 1 FROM ${snapshotTable} WHERE round=? AND key=records.key AND part=records.part)
      ) ORDER BY key LIMIT ?`,round,NOTICE_PREFIX,NOTICE_PREFIX+'\uffff',cursor,NOTICE_PREFIX,NOTICE_PREFIX+'\uffff',cursor,round,limit)
      .map(row=>row.key);
  }

  baseDeltas(round:number,limit:number) {
    return this.db.query<{sequence:number;bytes:number}>(
      `SELECT sequence,bytes FROM ${baseTable} WHERE round=? ORDER BY sequence LIMIT ?`,round,limit);
  }

  baseDelta(round:number,sequence:number) {
    return this.db.query<{kind:string;key:string;value:string;digest:string}>(
      `SELECT kind,key,value,digest FROM ${baseTable} WHERE round=? AND sequence=?`,round,sequence)[0];
  }

  noticeDeltas(round:number,limit:number) {
    return this.db.query<{key:string;version:number}>(`SELECT key,version FROM ${noticeTable} WHERE round=? ORDER BY key LIMIT ?`,round,limit);
  }

  finishBase(round:number,sequence:number,bytes:number):void {
    this.db.query(`DELETE FROM ${baseTable} WHERE round=? AND sequence=?`,round,sequence);
    this.db.query(`UPDATE ${stateTable} SET entries=entries-1,bytes=bytes-? WHERE singleton=1`,bytes);
  }

  finishNotice(round:number,key:string,version:number):void {
    this.db.query(`DELETE FROM ${noticeTable} WHERE round=? AND key=? AND version=?`,round,key,version);
    this.db.query(`UPDATE ${stateTable} SET entries=entries-1 WHERE singleton=1`);
  }
}
