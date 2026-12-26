import { createHash } from "node:crypto";
import { decryptSecret } from "../server/integrations.ts";
import type { Db } from "../server/types.ts";

type Table = {
  name: string;
  columns: string[];
  rows: (number|string|null)[][];
  digest: string;
};
interface Manifest {
  tables: Table[];
  pictures: {name:string;key:string;bytes:number;sha256:string}[];
  keys: string[];
  envDigest: string;
}
const hash = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");

// Enumerate allowed tables in dependency order. Never execute SQL from a backup.
const order = [
  "schema_migrations","categories","channel_threads","life_areas","todos","todo_completions",
  "todo_comments","memories","conversations","messages","reminders","channel_messages",
  "group_members","reflection_selections","reflection_exclusions","index_jobs","integration_settings",
  "notification_preferences","search_preferences","task_preferences","external_events","sessions",
  "scheduled_dispatches","store_products","digest_briefs","attachments","memory_attachments",
  "shared_pages","page_votes","page_events",
];

function requireMatch(pass: boolean, reason: string) {
  if (!pass) throw new Error(reason);
}
function restore(db: Db, snapshot: Manifest) {
  const tables = new Map(snapshot.tables.map(t=>[t.name,t]));
  requireMatch(tables.size===order.length && snapshot.tables.length===order.length,"inventory");
  for(const name of [...order].reverse()) db.exec("DELETE FROM "+name);
  let rows=0;
  for(const name of order) {
    const table=tables.get(name);
    if (!table) throw new Error("unknown table");
    const cols=(db.prepare("PRAGMA table_info("+name+")").all() as {name:string}[]).map(c=>c.name).sort();
    requireMatch(JSON.stringify(cols)===JSON.stringify(table.columns),"columns");
    const fields=["rowid",...cols].map(c=>'"'+c+'"').join(",");
    const insert=db.prepare("INSERT INTO "+name+"("+fields+") VALUES ("+["?",...cols.map(()=>"?")].join(",")+")");
    for (const row of table.rows) insert.run(...row);
    const digest=createHash("sha256");
    const read=db.prepare("SELECT rowid AS original_rowid,"+cols.map(c=>'"'+c+'"').join(",")+" FROM "+name+" ORDER BY rowid LIMIT 400 OFFSET ?");
    let count=0;
    for (;;) {
      const chunk = read.all(count) as Record<string,number|string|null>[];
      for (const row of chunk) {
        digest.update(JSON.stringify([row.original_rowid,...cols.map(c=>row[c])])+"\n");
      }
      count+=chunk.length;
      if (chunk.length < 400) break;
    }
    requireMatch(count===table.rows.length && digest.digest("hex")===table.digest,"readback");
    rows+=count;
  }
  const secrets=db.prepare("SELECT encrypted_secret FROM integration_settings WHERE encrypted_secret IS NOT NULL").all() as {encrypted_secret:string}[];
  for(const row of secrets) decryptSecret(row.encrypted_secret);
  requireMatch(db.prepare("PRAGMA foreign_key_check").all().length===0,"relationships");
  return {tables:order.length,rows,integrations:secrets.length};
}

export type ImportEnvironment = {
  PICTURES: R2Bucket;
  FIELDNOTE_IMPORT_ID?: string;
  FIELDNOTE_IMPORT_SHA256?: string;
};
// Only called by the unrouted staging Worker's scheduled handler. One fresh
// object per snapshot. No write path into an activated or previously loaded DB.
export async function importBackup(db: Db, env: ImportEnvironment) {
  const id=env.FIELDNOTE_IMPORT_ID;
  const bucket=env.PICTURES;
  if(!id || !env.FIELDNOTE_IMPORT_SHA256) throw new Error("bindings");
  const reportKey="migration/"+id+"/result.json";
  if(await bucket.head(reportKey)) return;
  let phase="download";
  try {
    const file=await bucket.get("migration/"+id+"/data.json");
    if(!file) throw new Error("missing");
    const body=await file.text();
    requireMatch(hash(body)===env.FIELDNOTE_IMPORT_SHA256,"manifest");
    const snapshot=JSON.parse(body) as Manifest;
    phase="environment";
    requireMatch(hash(JSON.stringify(snapshot.keys.map(k=>[k,process.env[k]])))===snapshot.envDigest,"settings");
    phase="pictures";
    for(const [i,pic] of snapshot.pictures.entries()) {
      requireMatch(pic.key==="pictures/"+id+"/"+i,"key");
      const object=await bucket.get(pic.key);
      if(!object || object.size!==pic.bytes || hash(new Uint8Array(await object.arrayBuffer()))!==pic.sha256) throw new Error("picture");
    }
    phase="database";
    const previous = db.prepare("SELECT value FROM cf_state WHERE key='verified'").get() as {value:string}|undefined;
    const result = previous ? JSON.parse(previous.value) : db.transaction(()=>{
      db.exec("PRAGMA defer_foreign_keys=ON");
      const counts=restore(db,snapshot);
      const insert=db.prepare("INSERT INTO cf_files VALUES (?,?,?,?,0)");
      for(const pic of snapshot.pictures) insert.run(pic.name,pic.key,pic.bytes,Date.now());
      const details = {...counts,settings:snapshot.keys.length,pictures:snapshot.pictures.length};
      db.prepare("INSERT INTO cf_state VALUES ('verified',?)").run(JSON.stringify(details));
      return details;
    })();
    phase="report";
    await bucket.put(reportKey,JSON.stringify({ok:true,...result}));
  } catch(error) {
    // A report must never contain row contents, credentials or a raw SQL error.
    const detail=error instanceof Error && /^(inventory|columns|readback|relationships|manifest|settings|picture|missing|unknown table)$/.test(error.message)
      ? error.message : "failed";
    await bucket.put(reportKey, JSON.stringify({ok:false,phase,detail}));
  }
}
