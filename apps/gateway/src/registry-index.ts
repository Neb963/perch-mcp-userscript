import { createHash } from 'node:crypto';
import { SqlRecords } from "./sql.js";
import {activityBlocksMutation} from '../../../packages/contracts/src/effect-policy.js';
import { ApiError } from "./common.js";
import { grantDueDates, grantEpochStatus, grantLifetimeValid, grantQuotaProjection, grantReservationDeadline } from './oauth-lifetime.js';
import { CanonicalActivity, type ActivityStorageMode, type ActivityMigrationStatus, type ActivityPage } from "./activity-storage.js";
import type {BaseChange} from './activity-source-capture.js';
import {MAX_PENDING_WORKSPACE_TERMINALS} from './operation-limits.js';
type Event = Record<string,unknown>;
type Key = { key: string };
type Kind = "approval"|"grant"|"permit"|"terminal-notice"|"idempotency"|"workspace"|"agent"|"library";
/** Only these kinds have hot count reads. Derived counts for all others are
 * computed on demand from indexed rows, avoiding permit/terminal write costs. */
const COUNTED_KINDS=new Set<Kind>(["idempotency","workspace","agent"]);
const PREFIXES = ["approval/","grant/","permit/","terminal-notice/","idempotency/","workspace/","agent/"] as const;
const TRACKED = (row:string) => `(${PREFIXES.map(p=>`${row}.key LIKE '${p}%'`).join(" OR ")} OR ${row}.key IN ('activity','library'))`;
const RETENTION = 7*86400000;
const UNCERTAIN = ["UNKNOWN","PARTIAL"];
function num(v:unknown):number|null { return typeof v==="number" && Number.isFinite(v) ? v : null; }
function keyOf(e:Event):string { return String(e.workspaceId)+"/"+String(e.operationId); }
function eventsByKey(events:Event[]):Map<string,Event> { return new Map(events.map(e=>[keyOf(e),e])); }
/** Derived metadata only; the existing chunked records remain canonical. */
export class RegistryIndex {
  private readonly canonicalActivity?: CanonicalActivity;
  private readonly activityMode: ActivityStorageMode;
  private grantQuotaTables:number;
  private grantQuotaReady=false;
  private grantDueTables:number;
  private grantDueReady=false;
  constructor(private db:SqlRecords, options: {activityStorageMode?: string} = {}) {
    const mode = options.activityStorageMode ?? "legacy";
    if (!["legacy", "prepare", "native"].includes(mode)) throw new ApiError("INCOMPATIBLE_VERSION", "Unrecognized canonical storage mode.", 409);
    this.activityMode = mode as ActivityStorageMode;
    const tables = db.query<{name:string}>("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('registry_index_version_v1','canonical_activity_meta_v2','canonical_activity_source_v2','canonical_activity_v2','registry_grant_quota_v2','registry_grant_quota_progress_v2','registry_grant_quota_dirty_v2','registry_grant_due_v3','registry_grant_due_progress_v3','registry_grant_due_dirty_v3')");
    this.grantQuotaTables=tables.filter(row=>row.name.startsWith('registry_grant_quota_')).length;
    this.grantDueTables=tables.filter(row=>row.name.startsWith('registry_grant_due_')).length;
    const canonicalTables=tables.filter(row=>row.name.startsWith("canonical_activity_"));
    if(canonicalTables.length!==0&&canonicalTables.length!==3)throw new Error("SQLITE_RECORD_CORRUPT");
    if (mode !== "legacy" || tables.some(row => row.name === "canonical_activity_meta_v2")) this.canonicalActivity = new CanonicalActivity(db);
    if (tables.some(row => row.name === "registry_index_version_v1")) return;
    db.transaction(()=>{
      db.query("CREATE TABLE registry_entity_v1 (key TEXT PRIMARY KEY, kind TEXT NOT NULL, due INTEGER, expires INTEGER, workspace TEXT NOT NULL, state TEXT NOT NULL, hold INTEGER NOT NULL, revision INTEGER, endpoint TEXT) WITHOUT ROWID");
      // Fresh v1 indexes can use the canonical key prefix for bounded pages.
      // The redundant kind/key index amplified every permit/terminal-notice
      // UPSERT. Already initialized databases retain their old index until a
      // separately authorized compatible migration; this is additive-safe.
      db.query("CREATE INDEX registry_due_v1 ON registry_entity_v1(kind,due) WHERE due IS NOT NULL");
      // Only three authoritative queries use a workspace index. Completed
      // permits and known terminal notices cannot satisfy any of them. Fresh
      // schemas therefore index only live grants, consumed permits and holds.
      // Existing initialized databases retain their original covering index.
      db.query("CREATE INDEX registry_workspace_grant_v1 ON registry_entity_v1(workspace,key) WHERE kind='grant' AND state='active'");
      db.query("CREATE INDEX registry_workspace_permit_v1 ON registry_entity_v1(workspace,key) WHERE kind='permit' AND state='consumed'");
      db.query("CREATE INDEX registry_workspace_hold_v1 ON registry_entity_v1(workspace,key) WHERE kind='terminal-notice' AND hold=1");
      db.query("CREATE INDEX registry_approval_v1 ON registry_entity_v1(kind,expires,key) WHERE kind='approval'");
      db.query("CREATE TABLE registry_dirty_v1 (key TEXT PRIMARY KEY) WITHOUT ROWID");
      db.query("CREATE TABLE registry_counts_v1 (kind TEXT PRIMARY KEY, count INTEGER NOT NULL) WITHOUT ROWID");
      db.query("CREATE TRIGGER registry_count_insert_v1 AFTER INSERT ON registry_entity_v1 WHEN NEW.kind IN ('idempotency','workspace','agent') BEGIN INSERT INTO registry_counts_v1 VALUES(NEW.kind,1) ON CONFLICT(kind) DO UPDATE SET count=count+1; END");
      db.query("CREATE TRIGGER registry_count_delete_v1 AFTER DELETE ON registry_entity_v1 WHEN OLD.kind IN ('idempotency','workspace','agent') BEGIN UPDATE registry_counts_v1 SET count=count-1 WHERE kind=OLD.kind; END");
      db.query("CREATE TABLE registry_activity_v1 (key TEXT PRIMARY KEY, base TEXT, notice TEXT, workspace TEXT NOT NULL, phase TEXT NOT NULL, held INTEGER NOT NULL, updated INTEGER NOT NULL) WITHOUT ROWID");
      db.query("CREATE INDEX registry_activity_order_v1 ON registry_activity_v1(held DESC,updated DESC,key)");
      db.query("CREATE INDEX registry_activity_workspace_v1 ON registry_activity_v1(workspace,held DESC,updated DESC,key)");
      db.query("CREATE INDEX registry_activity_phase_v1 ON registry_activity_v1(phase,held DESC,updated DESC,key)");
      db.query("CREATE INDEX registry_activity_both_v1 ON registry_activity_v1(workspace,phase,held DESC,updated DESC,key)");
      for(const [event,row] of [["INSERT","NEW"],["DELETE","OLD"]] as const)
        db.query(`CREATE TRIGGER registry_dirty_${event.toLowerCase()}_v1 AFTER ${event} ON records WHEN ${TRACKED(row)} BEGIN INSERT INTO registry_dirty_v1 VALUES(${row}.key) ON CONFLICT(key) DO NOTHING; END`);
      db.query(`CREATE TRIGGER registry_dirty_update_v1 AFTER UPDATE ON records BEGIN INSERT INTO registry_dirty_v1 SELECT OLD.key WHERE ${TRACKED("OLD")} ON CONFLICT(key) DO NOTHING; INSERT INTO registry_dirty_v1 SELECT NEW.key WHERE ${TRACKED("NEW")} ON CONFLICT(key) DO NOTHING; END`);
      for(const prefix of PREFIXES) db.query("INSERT OR IGNORE INTO registry_dirty_v1 SELECT DISTINCT key FROM records WHERE key>=? AND key<?",prefix,prefix+"\uffff");
      db.query("INSERT OR IGNORE INTO registry_dirty_v1 SELECT DISTINCT key FROM records WHERE key IN ('activity','library')");
      db.query("CREATE TABLE registry_index_version_v1 (version INTEGER PRIMARY KEY)");
      db.query("INSERT INTO registry_index_version_v1 VALUES(1)");
    });
  }
  private projectGrantQuota(key:string,record:Event|undefined):void {
    const quota=record&&key.startsWith('grant/')?grantQuotaProjection(record):undefined;
    if(!quota)this.db.query('DELETE FROM registry_grant_quota_v2 WHERE key=?',key);
    else this.db.query('INSERT INTO registry_grant_quota_v2 VALUES(?,?,?,?) ON CONFLICT(key) DO UPDATE SET phase=excluded.phase,expires=excluded.expires,credential_epoch=excluded.credential_epoch',
      key,quota.state,quota.expiresAt,quota.credentialEpoch);
    this.db.query('DELETE FROM registry_grant_quota_dirty_v2 WHERE key=?',key);
  }
  recordGrantLifecycleChange(key:string):void {
    if(this.grantQuotaTables!==3&&this.grantDueTables!==3)return;
    const record=this.db.get<Event>(key);
    if(this.grantQuotaTables===3)this.projectGrantQuota(key,record);
    if(this.grantDueTables===3)this.projectGrantDue(key,record);
  }
  private refreshGrantQuotaChanges():boolean {
    const changes=this.db.query<Key>('SELECT key FROM registry_grant_quota_dirty_v2 ORDER BY key LIMIT 65');
    for(const row of changes.slice(0,64))this.projectGrantQuota(row.key,this.db.get<Event>(row.key));
    return changes.length<=64;
  }
  advanceGrantQuotaProjection(start=false):boolean {
    if(!this.grantQuotaTables){
      if(!start)return true;
      this.db.transaction(()=>{
        this.db.query('CREATE TABLE registry_grant_quota_v2 (key TEXT PRIMARY KEY, phase TEXT NOT NULL, expires INTEGER, credential_epoch INTEGER) WITHOUT ROWID');
        this.db.query('CREATE INDEX registry_grant_quota_phase_v2 ON registry_grant_quota_v2(phase,credential_epoch,expires)');
        this.db.query('CREATE TABLE registry_grant_quota_progress_v2 (id INTEGER PRIMARY KEY, cursor TEXT)');
        this.db.query("INSERT INTO registry_grant_quota_progress_v2 VALUES(1,'grant/')");
        this.db.query('CREATE TABLE registry_grant_quota_dirty_v2 (key TEXT PRIMARY KEY) WITHOUT ROWID');
        // A compatible earlier writer may drain the v1 dirty index. Preserve
        // independent authoritative change hints for the newer quota reader.
        for(const [event,row] of [['INSERT','NEW'],['DELETE','OLD']] as const)
          this.db.query(`CREATE TRIGGER registry_grant_quota_${event.toLowerCase()}_v2 AFTER ${event} ON records WHEN ${row}.key LIKE 'grant/%' BEGIN INSERT INTO registry_grant_quota_dirty_v2 VALUES(${row}.key) ON CONFLICT(key) DO NOTHING; END`);
        this.db.query("CREATE TRIGGER registry_grant_quota_update_v2 AFTER UPDATE ON records BEGIN INSERT INTO registry_grant_quota_dirty_v2 SELECT OLD.key WHERE OLD.key LIKE 'grant/%' ON CONFLICT(key) DO NOTHING; INSERT INTO registry_grant_quota_dirty_v2 SELECT NEW.key WHERE NEW.key LIKE 'grant/%' ON CONFLICT(key) DO NOTHING; END");
      });
      this.grantQuotaTables=3;
    }
    if(this.grantQuotaTables!==3)throw new ApiError('GATEWAY_DEGRADED','The OAuth quota index cannot be verified.',503);
    this.grantQuotaReady=this.db.transaction(()=>{
      if(this.grantQuotaReady)return this.refreshGrantQuotaChanges();
      const progress=this.db.query<{cursor:string|null}>('SELECT cursor FROM registry_grant_quota_progress_v2 WHERE id=1')[0];
      if(!progress)throw new ApiError('GATEWAY_DEGRADED','The OAuth quota index cursor is unavailable.',503);
      if(progress.cursor===null)return this.refreshGrantQuotaChanges();
      const rows=this.db.query<Key>('SELECT DISTINCT key FROM records WHERE key>? AND key<? ORDER BY key LIMIT 65',progress.cursor,'grant/\uffff');
      for(const row of rows.slice(0,64))this.projectGrantQuota(row.key,this.db.get<Event>(row.key));
      const next=rows.length>64?rows[63]!.key:null;
      this.db.query('UPDATE registry_grant_quota_progress_v2 SET cursor=? WHERE id=1',next);
      return next===null&&this.refreshGrantQuotaChanges();
    });
    return this.grantQuotaReady;
  }
  grantQuotaProjectionPending():boolean {
    if(this.grantQuotaReady||this.grantQuotaTables!==3)return false;
    return this.db.query('SELECT id FROM registry_grant_quota_progress_v2 WHERE id=1 AND (cursor IS NOT NULL OR EXISTS (SELECT 1 FROM registry_grant_quota_dirty_v2))').length>0;
  }
  private projectGrantDue(key:string,record:Event|undefined):void {
    this.db.query('DELETE FROM registry_grant_due_v3 WHERE key=?',key);
    if(record&&(record.state==='revoked'||grantEpochStatus(record,Number.MAX_SAFE_INTEGER)!=='UNVERIFIED')){
      const epoch=record.state==='active'&&typeof record.credentialEpoch==='number'?record.credentialEpoch:0;
      for(const [dimension,due] of grantDueDates(record))
        this.db.query('INSERT INTO registry_grant_due_v3 VALUES(?,?,?,?)',key,dimension,epoch,due);
    }
    this.db.query('DELETE FROM registry_grant_due_dirty_v3 WHERE key=?',key);
  }
  advanceGrantDueProjection():void {
    if(!this.grantDueTables){
      this.db.transaction(()=>{
        this.db.query('CREATE TABLE registry_grant_due_v3 (key TEXT NOT NULL, dimension TEXT NOT NULL, credential_epoch INTEGER NOT NULL, due INTEGER NOT NULL, PRIMARY KEY(key,dimension)) WITHOUT ROWID');
        this.db.query('CREATE INDEX registry_grant_due_time_v3 ON registry_grant_due_v3(credential_epoch,due,key)');
        this.db.query('CREATE INDEX registry_grant_due_dimension_v3 ON registry_grant_due_v3(dimension,credential_epoch,due,key)');
        this.db.query('CREATE TABLE registry_grant_due_progress_v3 (id INTEGER PRIMARY KEY, cursor TEXT)');
        this.db.query("INSERT INTO registry_grant_due_progress_v3 VALUES(1,'grant/')");
        this.db.query('CREATE TABLE registry_grant_due_dirty_v3 (key TEXT PRIMARY KEY) WITHOUT ROWID');
        // Earlier writers can consume both historical dirty queues. Keep the
        // new lifecycle cursor and invalidation independent of those readers.
        for(const [event,row] of [['INSERT','NEW'],['DELETE','OLD']] as const)
          this.db.query(`CREATE TRIGGER registry_grant_due_${event.toLowerCase()}_v3 AFTER ${event} ON records WHEN ${row}.key LIKE 'grant/%' BEGIN INSERT INTO registry_grant_due_dirty_v3 VALUES(${row}.key) ON CONFLICT(key) DO NOTHING; END`);
        this.db.query("CREATE TRIGGER registry_grant_due_update_v3 AFTER UPDATE ON records BEGIN INSERT INTO registry_grant_due_dirty_v3 SELECT OLD.key WHERE OLD.key LIKE 'grant/%' ON CONFLICT(key) DO NOTHING; INSERT INTO registry_grant_due_dirty_v3 SELECT NEW.key WHERE NEW.key LIKE 'grant/%' ON CONFLICT(key) DO NOTHING; END");
      });
      this.grantDueTables=3;
    }
    if(this.grantDueTables!==3)throw new ApiError('GATEWAY_DEGRADED','The OAuth lifecycle index cannot be verified.',503);
    this.grantDueReady=this.db.transaction(()=>{
      const progress=this.db.query<{cursor:string|null}>('SELECT cursor FROM registry_grant_due_progress_v3 WHERE id=1')[0];
      if(!progress)throw new ApiError('GATEWAY_DEGRADED','The OAuth lifecycle index cursor is unavailable.',503);
      if(progress.cursor!==null){
        const rows=this.db.query<Key>('SELECT DISTINCT key FROM records WHERE key>? AND key<? ORDER BY key LIMIT 65',progress.cursor,'grant/\uffff');
        for(const {key} of rows.slice(0,64))this.projectGrantDue(key,this.db.get<Event>(key));
        const cursor=rows.length>64?rows[63]!.key:null;
        this.db.query('UPDATE registry_grant_due_progress_v3 SET cursor=? WHERE id=1',cursor);
        // Never allow an index backfill and a second full dirty batch to
        // amplify a single alarm pass.
        return cursor===null&&!this.grantDueDirty();
      }
      const rows=this.db.query<Key>('SELECT key FROM registry_grant_due_dirty_v3 ORDER BY key LIMIT 65');
      for(const {key} of rows.slice(0,64))this.projectGrantDue(key,this.db.get<Event>(key));
      return rows.length<=64;
    });
  }
  private grantDueDirty():boolean {
    return this.db.query<Key>('SELECT key FROM registry_grant_due_dirty_v3 LIMIT 1').length!==0;
  }
  grantDueProjectionPending():boolean {
    if(this.grantDueTables!==0)return !this.grantDueReady||this.grantDueDirty();
    return this.grantQuotaTables===3||this.db.query<Key>('SELECT key FROM records WHERE key>? AND key<? LIMIT 1','grant/','grant/\uffff').length!==0;
  }
  dueGrants(now:number,credentialEpoch:()=>number,sdk=false):string[]{
    if(!this.grantDueReady)return this.due('grant',now);
    const dimensions=sdk?['sdk']:['reservation','consent','revoked-retention'];
    const limit=sdk?4:128;
    const rows=[0,credentialEpoch()].flatMap(epoch=>dimensions.flatMap(dimension=>
      this.db.query<{key:string;due:number}>('SELECT key,due FROM registry_grant_due_v3 WHERE dimension=? AND credential_epoch=? AND due<? ORDER BY due,key LIMIT ?',
        dimension,epoch,now,limit)));
    rows.sort((a,b)=>a.due-b.due);
    return [...new Set(rows.map(row=>row.key))].slice(0,limit);
  }
  private setActivity(key:string, side:"base"|"notice", value:Event|null):void {
    if (this.canonicalActivity?.isNative()) {
      if (side === "notice") this.canonicalActivity.setNotice(key,value);
      return;
    }
    const old = this.db.query<{base:string|null;notice:string|null}>("SELECT base,notice FROM registry_activity_v1 WHERE key=?",key)[0];
    const encoded=value?JSON.stringify(value):null;
    if((old?.[side]??null)===encoded)return;
    const base=side==="base"?encoded:old?.base??null, notice=side==="notice"?encoded:old?.notice??null;
    const effective=notice??base;
    if(effective===null){this.db.query("DELETE FROM registry_activity_v1 WHERE key=?",key);return;}
    const e=JSON.parse(effective) as Event;
    const updated=Math.max(num(e.timestamp)??0,num((e.resolution as {timestamp?:unknown}|undefined)?.timestamp)??0);
    this.db.query("INSERT INTO registry_activity_v1 VALUES(?,?,?,?,?,?,?) ON CONFLICT(key) DO UPDATE SET base=excluded.base,notice=excluded.notice,workspace=excluded.workspace,phase=excluded.phase,held=excluded.held,updated=excluded.updated",key,base,notice,String(e.workspaceId),String(e.phase),Number(activityBlocksMutation(e)),updated);
  }
  private rebuildActivity():void {
    const events=eventsByKey(this.db.get<Event[]>("activity",[]));
    for(const {key} of this.db.query<Key>("SELECT key FROM registry_activity_v1 WHERE base IS NOT NULL"))if(!events.has(key))this.setActivity(key,"base",null);
    for(const [key,event] of events)this.setActivity(key,"base",event);
  }
  private sync(includeActivity=false,includeLibrary=false,keys?:readonly Key[]):void {
    this.db.transaction(()=>{
      // Monolithic legacy domains are reconciled only by their explicit readers.
      // Cleanup, grant checks and migration never materialize their full bodies.
      const excluded:string[]=[];
      if(!includeActivity)excluded.push("key<>'activity'");
      if(!includeLibrary)excluded.push("key<>'library'");
      for(const {key} of keys??this.db.query<Key>("SELECT key FROM registry_dirty_v1"+(excluded.length?" WHERE "+excluded.join(" AND "):"")+" ORDER BY key")){
        if(key==="activity") {
          if (!this.canonicalActivity?.isNative()) this.rebuildActivity();
        }
        else {
          const v=this.db.get<Event>(key);
          const kind=(key==="library"?"library":key.split("/")[0]) as Kind;
          if(v===undefined){
            this.db.query("DELETE FROM registry_entity_v1 WHERE key=?",key);
            if(kind==="terminal-notice")this.setActivity(key.slice("terminal-notice/".length),"notice",null);
          }else {
            if(!v||typeof v!=="object"||Array.isArray(v))throw new Error("SQLITE_RECORD_CORRUPT");
            let due:number|null=null, expires:number|null=null, hold=0;
            const event=v.event as Event|undefined;
            const malformedGrant=kind==='grant'&&!grantLifetimeValid(v);
            if(kind==='approval'||kind==='grant'&&!malformedGrant){
              due=expires=num(v.expiresAt);
              if(kind==='grant'){
                const reservation=grantReservationDeadline(v);
                if(reservation!==undefined){
                  expires=expires===null?reservation:Math.min(expires,reservation);
                  due=reservation>0?expires:null;
                }
                const dates=grantDueDates(v);
                due=dates.length?Math.min(...dates.map(([,date])=>date)):null;
              }
            }
            else if(kind==="idempotency")due=num(v.expires);
            else if(kind==="permit"&&v.state==="terminal"&&num(v.createdAt)!==null)due=Number(v.createdAt)+RETENTION;
            else if(kind==="terminal-notice"){
              const uncertain=UNCERTAIN.includes(String(v.phase));
              hold=Number(activityBlocksMutation({...event,phase:v.phase}));
              if(!hold)due=num(v.expires);
              // A known-terminal immutable receipt never had an uncertain
              // overlay. Setting a null notice would re-read canonical Activity
              // metadata and entry without changing them. Retain explicit
              // deletion cleanup and every UNKNOWN/PARTIAL overlay transition.
              if(uncertain&&event)
                this.setActivity(key.slice("terminal-notice/".length),"notice",event);
            }
            const workspace=kind==="terminal-notice"?key.split("/")[1]??"":String(v.workspaceId??"");
            const state=kind==='agent'?(v.suspended?'suspended':'active'):
              malformedGrant?'invalid-lifetime':String(v.state??v.phase??'');
            this.db.query("INSERT INTO registry_entity_v1 VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(key) DO UPDATE SET due=excluded.due,expires=excluded.expires,workspace=excluded.workspace,state=excluded.state,hold=excluded.hold,revision=excluded.revision,endpoint=excluded.endpoint",
              key,kind,due,expires,workspace,state,hold,kind==="library"?num(v.revision):null,kind==="agent"&&typeof v.endpoint==="string"?v.endpoint:null);
          }
        }
        this.db.query("DELETE FROM registry_dirty_v1 WHERE key=?",key);
      }
    });
  }
  /** Current binary writes known Activity changes atomically; only legacy writes rebuild. */
  putActivity(previous:Event[],next:Event[],change?:BaseChange):void {
    if (this.canonicalActivity?.isNative()) throw new ApiError("CONFLICT", "Native Activity requires individual canonical writes.",409);
    this.db.transaction(()=>{
      this.sync(true);
      const old=eventsByKey(previous), upcoming=eventsByKey(next);
      for(const key of old.keys())if(!upcoming.has(key))this.setActivity(key,"base",null);
      for(const [key,event] of upcoming)if(old.get(key)!==event)this.setActivity(key,"base",event);
      const write=()=>this.db.put("activity",next);
      if(change&&this.canonicalActivity)this.canonicalActivity.writeLegacyBase(change,write);
      else write();
      this.db.query("DELETE FROM registry_dirty_v1 WHERE key='activity'");
    });
  }
  appendActivity(event:Event):void {
    this.db.transaction(()=>{
      if (this.canonicalActivity?.isNative()) {
        this.sync();
        this.canonicalActivity.append(event);
      } else {
        const previous=this.db.get<Event[]>("activity",[]);
        this.putActivity(previous,[...previous,event].slice(-1000),{kind:'append',key:keyOf(event),value:event});
      }
    });
  }
  resolveActivity(workspaceId:string,operationId:string,resolution:unknown):void {
    this.db.transaction(()=>{
      if (this.canonicalActivity?.isNative()) {
        this.sync();
        this.canonicalActivity.resolve(workspaceId,operationId,resolution);
      } else {
        const previous=this.db.get<Event[]>("activity",[]);
        const key=workspaceId+'/'+operationId;
        if(previous.some(event=>keyOf(event)===key))
          this.putActivity(previous,previous.map(event=>keyOf(event)===key?{...event,resolution}:event),{kind:'resolve',key,value:resolution});
      }
    });
  }
  activityPage(raw:string|null,status:string|null,workspace:string|null,revision:number,hasOffset=false):ActivityPage {
    if (this.canonicalActivity?.isNative()) {
      if(hasOffset)throw new ApiError('INVALID_INPUT','Native Activity requires a keyset cursor.');
      this.sync();
      return this.canonicalActivity.page(raw,status,workspace,revision);
    }
    const parts=raw?.split(":"),offset=parts?Number(parts[1]):0;
    if ((parts&&(parts.length!==2||Number(parts[0])!==revision))||!Number.isSafeInteger(offset)||offset<0)
      throw new ApiError("STALE_REVISION","Activity changed; restart the list.",409);
    const all=this.activity(offset,status,workspace),end=offset+Math.min(100,all.length);
    return {items:all.slice(0,100),revision,cursor:all.length>100?revision+":"+end:null};
  }
  legacyActivityRecovery(raw:string|null,revision:number) {
    const frozen=this.canonicalActivity?.isNative()===true;
    const source=frozen?'native':`legacy-${revision}`;
    const token=raw===null?null:/^(native|legacy-(?:0|[1-9]\d{0,15}))\.(0|[1-9]\d{0,15})$/.exec(raw);
    const after=token?Number(token[2]):-1;
    if(raw!==null&&(!token||!Number.isSafeInteger(after)))
      throw new ApiError('INVALID_INPUT','An exact legacy recovery cursor is required.');
    if(token&&token[1]!==source)
      throw new ApiError('STALE_REVISION','Legacy Activity changed; restart exact recovery.',409);
    // Expose bounded original parts through the owner route even when they
    // contain malformed JSON. These bytes cannot authorize live Activity.
    const rows=this.db.query<{part:number;value:string|null}>(`SELECT part,
      CASE WHEN length(CAST(value AS BLOB))<=96000 AND length(value)<=32000 THEN value END AS value
      FROM records WHERE key='activity' AND part>? ORDER BY part LIMIT 3`,after);
    const parts=rows.slice(0,2).map(({part,value})=>{
      if(!Number.isSafeInteger(part)||part<0||value===null)
        throw new ApiError('GATEWAY_DEGRADED','A legacy Activity part exceeds the recovery read bound.',503);
      return {part,value,sha256:createHash('sha256').update(value).digest('hex')};
    });
    return {frozen,parts,cursor:rows.length>parts.length?`${source}.${parts.at(-1)!.part}`:null};
  }
  activityMigrationStatus():ActivityMigrationStatus {
    return this.canonicalActivity?.status() ?? {version:2,stage:"LEGACY",authority:"legacy",sequence:0,revision:0,rollback:"legacy-compatible"};
  }
  advanceActivityMigration(limit=32):ActivityMigrationStatus {
    const before=this.canonicalActivity?.status().stage;
    const status=this.canonicalActivity?.advance(this.activityMode,limit) ?? this.activityMigrationStatus();
    if(status.stage==="NATIVE"&&before!=="NATIVE")this.db.query("DELETE FROM registry_dirty_v1 WHERE key='activity'");
    return status;
  }
  restartActivityMigration():ActivityMigrationStatus {
    if (!this.canonicalActivity || this.activityMode==="legacy") throw new ApiError("CONFLICT","Enable prepare mode before starting Activity migration.",409);
    return this.canonicalActivity.restart();
  }
  activityMigrationPending():boolean {
    if (!this.canonicalActivity || this.activityMode==="legacy") return false;
    const stage=this.canonicalActivity.status().stage;
    return stage!=="NATIVE"&&stage!=="BLOCKED"&&(stage!=="VERIFIED"||this.activityMode==="native"||this.canonicalActivity.capturePending());
  }
  allowActivityAdmission():boolean {
    if(!this.canonicalActivity||this.activityMode==='legacy')return true;
    return this.canonicalActivity.allowAdmission(maximum=>{
      const total=this.count('workspace');
      // Earlier writers could add up to eight live Operations to the
      // pending count. Current writers reserve each live receipt inside
      // the same 128-slot bound, including the separate execution slot.
      const historicalUnreservedOperations=8;
      const perWorkspace=MAX_PENDING_WORKSPACE_TERMINALS+historicalUnreservedOperations;
      const examined=256;
      const excess=total-Math.floor(maximum/perWorkspace);
      if(excess<=0||excess>examined)return total*perWorkspace;
      // Only a pristine identity can prove there were no terminal promises.
      // Previously bound, partially readable and unchecked rows stay reserved.
      const neverBound=this.db.query<{count:number}>(`SELECT COUNT(*) AS count FROM (
        SELECT key FROM registry_entity_v1 WHERE key>=? AND key<? ORDER BY key LIMIT ?
      ) AS candidates JOIN records AS source ON source.key=candidates.key AND source.part=0
      WHERE CASE WHEN json_valid(source.value) THEN
        candidates.key='workspace/'||json_extract(source.value,'$.id') AND
        json_type(source.value,'$.binding')='null' AND
        json_type(source.value,'$.epoch')='integer' AND json_extract(source.value,'$.epoch')=0 AND
        json_type(source.value,'$.bindingRevision')='integer' AND json_extract(source.value,'$.bindingRevision')=0 AND
        COALESCE(json_type(source.value,'$.recoveryBinding'),'null')='null'
      ELSE 0 END AND NOT EXISTS (SELECT 1 FROM records WHERE key=candidates.key AND part>0)`,
      'workspace/','workspace/\uffff',examined)[0]!.count;
      return (neverBound<=total?total-neverBound:total)*perWorkspace;
    });
  }
  due(kind:Kind,now:number):string[]{this.sync();return this.db.query<Key>("SELECT key FROM registry_entity_v1 WHERE kind=? AND due IS NOT NULL AND due<? ORDER BY due LIMIT 128",kind,now).map(r=>r.key);}
  refreshGrantProjection(key:string):void {
    this.db.query('INSERT OR IGNORE INTO registry_dirty_v1(key) VALUES(?)',key);
  }
  nextDue(credentialEpoch:()=>number=()=>1):number|undefined {
    this.sync();
    const kinds:Kind[]=['approval','permit','terminal-notice','idempotency'];
    if(!this.grantDueReady)kinds.push('grant');
    const times=kinds.map(kind=>this.db.query<{due:number}>(
      'SELECT due FROM registry_entity_v1 WHERE kind=? AND due IS NOT NULL ORDER BY due LIMIT 1',kind)[0]?.due)
      .filter((n):n is number=>n!==undefined);
    if(this.grantDueReady)for(const epoch of [0,credentialEpoch()]){
      const first=this.db.query<{due:number}>('SELECT due FROM registry_grant_due_v3 WHERE credential_epoch=? ORDER BY due LIMIT 1',epoch)[0];
      if(first)times.push(first.due);
    }
    return times.length?Math.min(...times):undefined;
  }
  count(kind:Kind):number {
    this.sync();
    if(COUNTED_KINDS.has(kind))
      return this.db.query<{count:number}>("SELECT count FROM registry_counts_v1 WHERE kind=?",kind)[0]?.count??0;
    // This non-hot path retains exact counts on both fresh and legacy schemas
    // even if a previous binary tracked additional kinds in the side table.
    return this.db.query<{count:number}>("SELECT count(*) AS count FROM registry_entity_v1 WHERE kind=?",kind)[0]?.count??0;
  }
  grantQuota(now:number,epoch:number):{active:number;pending:number;exchanging:number} {
    if(!this.grantQuotaReady)throw new ApiError('GATEWAY_DEGRADED','The OAuth quota index is being prepared.',503);
    if(!this.refreshGrantQuotaChanges())throw new ApiError('GATEWAY_DEGRADED','The OAuth quota index has unreconciled changes.',503);
    const result={active:0,pending:0,exchanging:0};
    for(const row of this.db.query<{phase:string;count:number}>(
      'SELECT phase,count(*) AS count FROM registry_grant_quota_v2 WHERE (expires IS NULL OR expires>?) AND (credential_epoch IS NULL OR credential_epoch=?) GROUP BY phase',now,epoch)){
      if(row.phase==='provisional')result.pending=row.count;
      else if(row.phase==='active'||row.phase==='exchanging')result[row.phase]=row.count;
      else throw new ApiError('GATEWAY_DEGRADED','The OAuth quota index contains an invalid phase.',503);
    }
    return result;
  }
  approvalRetryAfter(now:number):number|undefined {
    this.sync();
    const active="SELECT expires FROM registry_entity_v1 WHERE kind='approval' AND expires>? ORDER BY expires LIMIT 1";
    if(!this.db.query(active+' OFFSET 99',now).length)return undefined;
    const first=this.db.query<{expires:number}>(active,now)[0]!;
    return Math.max(1,Math.min(300,Math.ceil((first.expires-now)/1000)));
  }
  page(kind:Kind,offset:number,now:number):string[]{
    this.sync();
    // Legacy Library is one canonical singleton, not a prefix namespace.
    if(kind==="library"){
      const singleton=this.db.query<{key:string;kind:string}>(
        "SELECT key,kind FROM registry_entity_v1 WHERE key='library' LIMIT 1");
      if(singleton.some(row=>row.kind!=="library"))throw new Error("SQLITE_RECORD_CORRUPT");
      return offset===0?singleton.map(row=>row.key):[];
    }
    const prefix=kind+"/";
    const rows=kind==="approval"?
      this.db.query<{key:string;kind:string}>("SELECT key,kind FROM registry_entity_v1 WHERE key>=? AND key<? AND expires>? ORDER BY key LIMIT 100 OFFSET ?",
        prefix,prefix+"\uffff",now,offset):
      this.db.query<{key:string;kind:string}>("SELECT key,kind FROM registry_entity_v1 WHERE key>=? AND key<? ORDER BY key LIMIT 100 OFFSET ?",
        prefix,prefix+"\uffff",offset);
    // Dirty legacy writes still produce the same derived Kind as canonical
    // key prefix. A corrupted projection never becomes a result list.
    if(rows.some(row=>row.kind!==kind))throw new Error("SQLITE_RECORD_CORRUPT");
    return rows.map(row=>row.key);
  }
  grants(workspace:string):string[]{this.sync();return this.db.query<Key>("SELECT key FROM registry_entity_v1 WHERE kind='grant' AND workspace=? AND state='active'",workspace).map(r=>r.key);}
  activeGrantKeys():string[]{
    this.sync();
    return this.db.query<Key>("SELECT key FROM registry_entity_v1 WHERE kind='grant' AND state='active'").map(row=>row.key);
  }
  recordGrantRecovery(key:string):void {this.sync(false,false,[{key}]);}
  bindingBlocked(workspace:string):boolean {this.sync();return !!(this.db.query("SELECT key FROM registry_entity_v1 WHERE kind='permit' AND workspace=? AND state='consumed' LIMIT 1",workspace).length||this.db.query("SELECT key FROM registry_entity_v1 WHERE kind='terminal-notice' AND workspace=? AND hold=1 LIMIT 1",workspace).length);}
  libraryRevision():number {this.sync(false,true);return this.db.query<{revision:number|null}>("SELECT revision FROM registry_entity_v1 WHERE key='library'")[0]?.revision??0;}
  activity(offset:number,status:string|null,workspace:string|null):Event[] {
    if(this.canonicalActivity?.isNative())throw new ApiError("STALE_REVISION","Native Activity requires a keyset cursor; restart the list.",409);
    this.sync(true);
    const where:string[]=[], args:(string|number)[]=[];
    if(workspace){where.push("workspace=?");args.push(workspace);}
    if(status){where.push("phase=?");args.push(status);}
    args.push(offset);
    return this.db.query<{base:string|null;notice:string|null}>("SELECT base,notice FROM registry_activity_v1"+(where.length?" WHERE "+where.join(" AND "):"")+" ORDER BY held DESC,updated DESC,key LIMIT 101 OFFSET ?",...args).map(r=>JSON.parse((r.notice??r.base)!) as Event);
  }
}
