// Run only against an offline backup, in a private folder outside the repo.
// This tool never connects to a live application or uploads any data.
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import Database from "better-sqlite3";
import assert from "node:assert/strict";

const digest = bytes => createHash("sha256").update(bytes).digest("hex");
const output = (name,value) => writeFileSync(name,value,{flag:"wx",mode:0o600});
function pack(dir) {
  assert.ok(!dir.startsWith(process.cwd()+sep) && dir !== process.cwd());
  assert.equal(lstatSync(dir).mode & 0o077,0);
  const bindings=JSON.parse(readFileSync(join(dir,"bindings.json"),"utf8"));
  const id=bindings.FIELDNOTE_IMPORT_ID;
  assert.match(id,/^[0-9a-f]{32}$/);
  const source=join(dir,"source");
  const db=new Database(join(source,"snapshot.db"),{readonly:true,fileMustExist:true});
  assert.equal(db.pragma("integrity_check",{simple:true}),"ok");
  assert.equal(db.pragma("foreign_key_check").length,0);

  const tables=db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(({name})=>{
    assert.match(name,/^[a-z_]+$/);
    const columns=db.pragma("table_info("+name+")").map(c=>c.name).sort();
    for(const col of columns) assert.match(col,/^[a-z0-9_]+$/);
    const rows=db.prepare("SELECT rowid,"+columns.map(c=>'"'+c+'"').join(",")+" FROM "+name+" ORDER BY rowid").raw().all();
    const hash=createHash("sha256");
    for (const row of rows) {
      assert.ok(Number.isSafeInteger(row[0]) && row.every(v=>v===null||typeof v==="string"||typeof v==="number"));
      hash.update(JSON.stringify(row)+"\n");
    }
    return {name,columns,rows,digest:hash.digest("hex")};
  });
  const pictures=db.prepare("SELECT DISTINCT file_name AS name, byte_size AS bytes, sha256 FROM attachments ORDER BY file_name").all();
  for(const [index, pic] of pictures.entries()){
    assert.match(pic.name,/^[a-zA-Z0-9_-]+\.[A-Za-z0-9]+$/);
    const path=join(source,pic.name);
    assert.ok(lstatSync(path).isFile());
    const file=readFileSync(path);
    assert.ok(file.length===pic.bytes && digest(file)===pic.sha256);
    pic.key="pictures/"+id+"/"+index;
  }
  db.close();
  const keys=Object.keys(bindings).filter(k=>!k.startsWith("FIELDNOTE_")).sort();
  const envDigest=digest(JSON.stringify(keys.map(key=>[key,bindings[key]])));
  const data=JSON.stringify({tables,pictures,keys,envDigest});
  output(join(dir,"import.json"),data);
  output(join(dir,"secrets.json"),JSON.stringify({...bindings,FIELDNOTE_IMPORT_SHA256:digest(data)}));
  console.log("Prepared",tables.length,"tables,",pictures.length,"objects,",Buffer.byteLength(data),"manifest bytes");
}
try {pack(resolve(process.argv[2]));} catch {console.error("Private package failed validation or output already exists");process.exitCode=1;}
