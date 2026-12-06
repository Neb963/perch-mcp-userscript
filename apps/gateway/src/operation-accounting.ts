import { SqlRecords } from './sql.js';
import { serializedBytes } from './serialized-bytes.js';

interface Payloads {
  args?: unknown;
  result?: unknown;
  lateObservation?: unknown;
}

type Sizes = {
  argBytes: number;
  resultBytes: number;
  lateBytes: number;
};

type State = Sizes & {
  accountingVersion: number;
  source: 'legacy' | 'native';
  phase: 'BACKFILL' | 'VERIFY' | 'READY';
  cursor: string;
  rowCount: number;
  checkedRows: number;
  checkedArgs: number;
  checkedResults: number;
  checkedLate: number;
};

type Key = { key: string };
const accountingVersion = 1;
const batchRows = 16;
const batchBytes = 1024 * 1024;
const corrupt = () => new Error('SQLITE_RECORD_CORRUPT');
const sizes = (record: Payloads): Sizes => ({
  argBytes: serializedBytes(JSON.stringify(record.args)),
  resultBytes: serializedBytes(JSON.stringify(record.result)),
  lateBytes: serializedBytes(JSON.stringify(record.lateObservation)),
});

/** Disposable byte projection. The payloads and receipt digests remain canonical. */
export class OperationAccounting {
  private complete = false;

  constructor(private readonly db: SqlRecords, private readonly native: () => boolean) {
    this.db.transaction(() => {
      if (!db.query("SELECT name FROM sqlite_master WHERE type='table' AND name='op_byte_state_v1'").length) {
        db.query(`CREATE TABLE op_byte_state_v1 (
          id INTEGER PRIMARY KEY CHECK(id=1), accountingVersion INTEGER NOT NULL,
          source TEXT NOT NULL, phase TEXT NOT NULL, cursor TEXT NOT NULL,
          rowCount INTEGER NOT NULL DEFAULT 0, argBytes INTEGER NOT NULL DEFAULT 0,
          resultBytes INTEGER NOT NULL DEFAULT 0, lateBytes INTEGER NOT NULL DEFAULT 0,
          checkedRows INTEGER NOT NULL DEFAULT 0, checkedArgs INTEGER NOT NULL DEFAULT 0,
          checkedResults INTEGER NOT NULL DEFAULT 0, checkedLate INTEGER NOT NULL DEFAULT 0)`);
        db.query(`CREATE TABLE op_bytes_v1 (key TEXT PRIMARY KEY,
          argBytes INTEGER NOT NULL CHECK(argBytes>=0), resultBytes INTEGER NOT NULL CHECK(resultBytes>=0),
          lateBytes INTEGER NOT NULL CHECK(lateBytes>=0)) WITHOUT ROWID`);
        db.query('CREATE TABLE op_byte_dirty_v1 (key TEXT PRIMARY KEY) WITHOUT ROWID');
        for (const [event, increase, decrease] of [
          ['INSERT', 'NEW', null], ['DELETE', null, 'OLD'], ['UPDATE', 'NEW', 'OLD'],
        ] as const) {
          const transfer = (field: string) =>
            `${increase ? `+${increase}.${field}` : ''}${decrease ? `-${decrease}.${field}` : ''}`;
          const count = event === 'INSERT' ? '+1' : event === 'DELETE' ? '-1' : '';
          const key = increase ?? decrease;
          const verified = `CASE WHEN phase = 'VERIFY' AND ${key}.key <= cursor THEN 1 ELSE 0 END`;
          db.query(`CREATE TRIGGER op_byte_sum_${event.toLowerCase()}_v1 AFTER ${event} ON op_bytes_v1
            BEGIN UPDATE op_byte_state_v1 SET rowCount=rowCount${count},
              argBytes=argBytes${transfer('argBytes')}, resultBytes=resultBytes${transfer('resultBytes')},
              lateBytes=lateBytes${transfer('lateBytes')},
              checkedRows=checkedRows${count ? `+(${count})*(${verified})` : ''},
              checkedArgs=checkedArgs+(0${transfer('argBytes')})*(${verified}),
              checkedResults=checkedResults+(0${transfer('resultBytes')})*(${verified}),
              checkedLate=checkedLate+(0${transfer('lateBytes')})*(${verified})
              WHERE id=1; END`);
        }
        db.query("INSERT INTO op_byte_state_v1(id,accountingVersion,source,phase,cursor) VALUES(1,?,?,'BACKFILL','')",
          accountingVersion, native() ? 'native' : 'legacy');
      }
      const state = this.state();
      this.complete = state.phase === 'READY';
      if (!this.complete) {
        this.watch('records', 'legacy');
        this.watchNative();
        if (state.phase === 'BACKFILL' && state.cursor === '' && state.rowCount === 0 &&
            !this.keys('', 1).length && !this.dirty(1).length) this.activate();
      }
    });
  }

  get ready(): boolean { return this.complete; }

  private state(): State {
    const row = this.db.query<State>('SELECT * FROM op_byte_state_v1 WHERE id=1')[0];
    if (!row || row.accountingVersion !== accountingVersion ||
        row.source !== (this.native() ? 'native' : 'legacy') ||
        !['BACKFILL', 'VERIFY', 'READY'].includes(row.phase)) throw corrupt();
    return row;
  }

  private watch(table: string, source: State['source']): void {
    for (const [event, reference] of [['INSERT', 'NEW'], ['UPDATE', 'NEW'], ['DELETE', 'OLD']] as const) {
      this.db.query(`CREATE TRIGGER IF NOT EXISTS op_byte_dirty_${table}_${event.toLowerCase()}_v1
        AFTER ${event} ON ${table} WHEN ${reference}.key LIKE 'operation/%'
        AND EXISTS (SELECT 1 FROM op_byte_state_v1 WHERE id=1 AND source='${source}' AND phase<>'READY')
        BEGIN INSERT INTO op_byte_dirty_v1 VALUES(${reference}.key)
          ON CONFLICT(key) DO NOTHING; END`);
    }
  }

  private watchNative(): void {
    if (this.db.query("SELECT name FROM sqlite_master WHERE name='operation_native_v2'").length)
      for (const table of ['operation_native_v2', 'operation_args_v2', 'operation_result_v2']) this.watch(table, 'native');
  }

  /** The canonical migration has already verified that both sources agree. */
  switchToNative(): void {
    this.watchNative();
    this.db.query("UPDATE op_byte_state_v1 SET source='native' WHERE id=1");
  }

  private keys(cursor: string, limit: number): Key[] {
    return this.native()
      ? this.db.query<Key>('SELECT key FROM operation_native_v2 WHERE key>? ORDER BY key LIMIT ?', cursor, limit)
      : this.db.query<Key>("SELECT key FROM records WHERE key>='operation/' AND key<'operation/\uffff' AND key>? GROUP BY key ORDER BY key LIMIT ?", cursor, limit);
  }

  private dirty(limit: number): Key[] {
    return this.db.query<Key>('SELECT key FROM op_byte_dirty_v1 ORDER BY key LIMIT ?', limit);
  }

  record(key: string, record: Payloads | undefined): void {
    if (record === undefined) this.db.query('DELETE FROM op_bytes_v1 WHERE key=?', key);
    else {
      const size = sizes(record);
      this.db.query(`INSERT INTO op_bytes_v1 VALUES(?,?,?,?) ON CONFLICT(key) DO UPDATE SET
        argBytes=excluded.argBytes,resultBytes=excluded.resultBytes,lateBytes=excluded.lateBytes
        WHERE argBytes<>excluded.argBytes OR resultBytes<>excluded.resultBytes OR lateBytes<>excluded.lateBytes`,
      key, size.argBytes, size.resultBytes, size.lateBytes);
    }
    if (!this.complete) this.db.query('DELETE FROM op_byte_dirty_v1 WHERE key=?', key);
  }

  usage(): Sizes | undefined {
    if (!this.complete) return undefined;
    const row = this.db.query<Sizes>(
      "SELECT argBytes,resultBytes,lateBytes FROM op_byte_state_v1 WHERE id=1 AND accountingVersion=? AND phase='READY'",
      accountingVersion,
    )[0];
    if (!row || Object.values(row).some(value => !Number.isSafeInteger(value) || value < 0)) throw corrupt();
    return { ...row };
  }

  progress(): Pick<State, 'accountingVersion' | 'source' | 'phase' | 'cursor' | 'rowCount'> {
    const { accountingVersion, source, phase, cursor, rowCount } = this.state();
    return { accountingVersion, source, phase, cursor, rowCount };
  }

  private activate(): void {
    this.db.query("UPDATE op_byte_state_v1 SET phase='READY',cursor='' WHERE id=1");
    // Earlier Worker binaries reject an unknown Workspace schema on startup.
    this.db.put('schema', 3);
    this.db.afterCommit(() => { this.complete = true; });
  }

  step(read: (key: string) => (Payloads & object) | undefined, estimate: (key: string) => number): void {
    if (this.complete) return;
    this.db.transaction(() => {
      const state = this.state();
      const dirty = this.dirty(batchRows);
      const keys = dirty.length ? dirty : this.keys(state.cursor, batchRows);
      let processed = 0, bytes = 0;
      let checkedArgs = 0, checkedResults = 0, checkedLate = 0;
      let cursor = state.cursor;
      for (const { key } of keys) {
        const size = estimate(key);
        if (processed > 0 && bytes + size > batchBytes) break;
        const value = read(key);
        if (dirty.length || state.phase === 'BACKFILL') this.record(key, value);
        else {
          if (!value) throw corrupt();
          const expected = sizes(value);
          const actual = this.db.query<Sizes>('SELECT argBytes,resultBytes,lateBytes FROM op_bytes_v1 WHERE key=?', key)[0];
          if (!actual || actual.argBytes !== expected.argBytes ||
              actual.resultBytes !== expected.resultBytes || actual.lateBytes !== expected.lateBytes) throw corrupt();
          checkedArgs += expected.argBytes;
          checkedResults += expected.resultBytes;
          checkedLate += expected.lateBytes;
        }
        processed++;
        bytes += size;
        cursor = key;
      }
      if (dirty.length) return;
      if (processed > 0) {
        this.db.query(`UPDATE op_byte_state_v1 SET cursor=?, checkedRows=checkedRows+?,
          checkedArgs=checkedArgs+?,checkedResults=checkedResults+?,checkedLate=checkedLate+? WHERE id=1`,
        cursor, state.phase === 'VERIFY' ? processed : 0, checkedArgs, checkedResults, checkedLate);
      } else if (state.phase === 'BACKFILL') {
        this.db.query("UPDATE op_byte_state_v1 SET phase='VERIFY',cursor='' WHERE id=1");
      } else {
        if (state.rowCount !== state.checkedRows || state.argBytes !== state.checkedArgs ||
            state.resultBytes !== state.checkedResults || state.lateBytes !== state.checkedLate) throw corrupt();
        this.activate();
      }
    });
  }
}
