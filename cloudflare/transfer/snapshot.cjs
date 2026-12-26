const fs = require("node:fs");
const path = require("node:path");
const {createHash} = require("node:crypto");
const {gzipSync} = require("node:zlib");
const Database = require("better-sqlite3");
process.umask(0o077);
async function run(){
  const work = fs.mkdtempSync("/tmp/fieldnote-export-");
  const file=work+"/snapshot.db";
  try {
    const source = new Database("/data/assistant.db",{readonly:true,fileMustExist:true});
    await source.backup(file);
    source.close();
    const snapshot = new Database(file,{readonly:true,fileMustExist:true});
    if(snapshot.pragma("integrity_check",{simple:true})!=="ok" || snapshot.pragma("foreign_key_check").length)throw Error("check");
    const expected = snapshot.prepare("SELECT DISTINCT file_name,sha256,byte_size FROM attachments").all();
    snapshot.close();
    const folder="/data/attachments";
    const filenames=fs.readdirSync(folder);
    const hash=b=>createHash("sha256").update(b).digest("hex");
    const packed = [file,...filenames.map(name=>{
      if(!/^[A-Za-z0-9_-]+\.[a-zA-Z0-9]+$/.test(name))throw Error("filename");
      return path.join(folder,name);
    })].map(p=>{
      if(!fs.lstatSync(p).isFile())throw Error("filetype");
      const bytes = fs.readFileSync(p);
      return {name:path.basename(p),hash:hash(bytes),size:bytes.length,body:bytes.toString("base64")};
    });
    for(const row of expected)if(!packed.some(f=>f.name===row.file_name&&f.size===row.byte_size&&f.hash===row.sha256))throw Error("mismatch");
    const bytes=gzipSync(JSON.stringify(packed),{level:2});
    process.stdout.write("FIELDNOTE_BEGIN:"+hash(bytes)+":"+bytes.toString("base64")+":FIELDNOTE_END\n");
  } finally {
    fs.rmSync(work,{recursive:true,force:true});
  }
}
run().catch(()=>{console.error("Snapshot verification failed");process.exitCode=1});
