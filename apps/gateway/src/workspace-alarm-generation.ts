import type { SqlRecords } from './sql.js';

const generationTable = 'workspace_alarm_generation_v1';
const watched = {
  records: {
    insert: "NEW.key='outbox-retry-at'",
    update: "NEW.key='outbox-retry-at' AND (OLD.key<>NEW.key OR CAST(NEW.value AS INTEGER)<CAST(OLD.value AS INTEGER))",
  },
  operation_native_v2: {
    insert: 'NEW.due IS NOT NULL OR NEW.pending=1',
    update: `NEW.pending>OLD.pending OR (NEW.due IS NOT NULL AND (OLD.due IS NULL OR NEW.due<OLD.due)
      AND (OLD.pending=0 OR NEW.due<COALESCE(
        (SELECT CAST(value AS INTEGER) FROM records WHERE key='outbox-retry-at' AND part=0),
        CAST(unixepoch('subsec')*1000 AS INTEGER)+1000)))
      OR (NEW.retention IS NOT NULL AND OLD.retention IS NULL AND
        (SELECT eligible FROM operation_native_stats_v2 WHERE id=1)>=1000)`,
  },
  operation_key_v2: {insert:'1',update:'NEW.retainUntil<OLD.retainUntil'},
  operation_migration_v2: {insert:'1',update:'NEW.stage<>OLD.stage'},
  operation_dirty_v1: {insert:'1'},
  operation_migration_dirty_v2: {insert:'1'},
  workspace_maintenance_dirty_v2: {insert:'1'},
  op_byte_state_v1: {insert:'1',update:'NEW.phase<>OLD.phase OR NEW.source<>OLD.source'},
} as const;
type Source = keyof typeof watched;

/** Persistent observation fence for storage alarm reconciliation. Triggers
 * advance it when an earlier obligation can appear, including compatible
 * writes. Removing or postponing an obligation cannot invalidate an
 * earlier alarm, so those writes do not advance the generation. */
export class WorkspaceAlarmGeneration {
  constructor(private readonly db: SqlRecords) {
    db.transaction(()=>{
      db.query(`CREATE TABLE IF NOT EXISTS ${generationTable} (
        id INTEGER PRIMARY KEY CHECK(id=1), revision INTEGER NOT NULL CHECK(revision>=0))`);
      db.query(`INSERT OR IGNORE INTO ${generationTable} VALUES(1,0)`);
      const sources=Object.keys(watched) as Source[];
      const tables=db.query<{name:string}>(`SELECT name FROM sqlite_master WHERE type='table' AND
        name IN (${sources.map(()=>'?').join(',')})`,...sources);
      const nativeSchema=tables.some(table=>table.name==='operation_native_v2');
      for (const {name} of tables) this.attach(name as Source,nativeSchema);
    });
  }

  private attach(source:Source,nativeSchema:boolean):void {
    for(const [event,base] of Object.entries(watched[source])){
      // Admission stores its new Operation and key in one transaction. Its
      // earlier native deadline already advances the observation fence.
      const condition=source==='operation_key_v2'&&event==='insert'&&nativeSchema?`NOT EXISTS (
        SELECT 1 FROM operation_native_v2 WHERE key='operation/'||NEW.operationId AND active=1
          AND created=NEW.retainUntil-604800000 AND due<=NEW.retainUntil
          AND EXISTS (SELECT 1 FROM operation_migration_v2 WHERE id=1 AND stage='NATIVE'))`:base;
      this.db.query(`CREATE TRIGGER IF NOT EXISTS workspace_alarm_${source}_${event}_v1
        AFTER ${event.toUpperCase()} ON ${source} WHEN ${condition}
        BEGIN UPDATE ${generationTable} SET revision=revision+1 WHERE id=1; END`);
    }
  }

  read():number {
    const revision=this.db.query<{revision:number}>(`SELECT revision FROM ${generationTable} WHERE id=1`)[0]?.revision;
    if(typeof revision!=='number'||!Number.isSafeInteger(revision)||revision<0)throw new Error('SQLITE_RECORD_CORRUPT');
    return revision;
  }
}
