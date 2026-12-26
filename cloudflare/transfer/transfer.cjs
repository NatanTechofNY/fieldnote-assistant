// Run from a freshly created mode-700 directory outside the repository.
const fs=require("node:fs");
const {spawnSync}=require("node:child_process");
const {createHash, randomBytes}=require("node:crypto");
const {gunzipSync}=require("node:zlib");
const path=require("node:path");
const folder=process.cwd();
const repo=path.resolve(__dirname,"../..");
process.umask(0o077);
if ((fs.statSync(folder).mode & 0o077) || folder===repo || folder.startsWith(repo+path.sep)) {
  throw new Error("Use a private folder outside this repository");
}
const linked=process.env.FIELDNOTE_RAILWAY_DIRECTORY;
const hash=b=>createHash("sha256").update(b).digest("hex");
function collect(){
 const r=spawnSync("railway",["variable","list","-s","fieldnote-assistant","-e","production","--json"],{cwd:linked,encoding:"utf8"});
 if(r.status!==0)throw Error();
 const vars=JSON.parse(r.stdout);
 const values={};
 const keys="ALGOLIA_ADMIN_API_KEY ALGOLIA_AGENT_API_KEY ALGOLIA_AGENT_ID ALGOLIA_APPLICATION_ID ALGOLIA_MEMORY_INDEX ALGOLIA_SEARCH_API_KEY ALGOLIA_TODO_INDEX APP_ADMIN_PASSWORD APP_ALLOW_NO_AUTH BRIGHTDATA_API_TOKEN BRIGHTDATA_DAILY_LIMIT BRIGHTDATA_TIMEOUT_MS GIPHY_API_KEY IMAGE_INPUT OPENAI_API_KEY OPENAI_VISION_MODEL SENDBLUE_API_BASE_URL SETTINGS_ENCRYPTION_KEY VITE_ALGOLIA_AGENT_ID VITE_ALGOLIA_APPLICATION_ID VITE_ALGOLIA_SEARCH_API_KEY VITE_ALGOLIA_TODO_INDEX".split(" ");
 for(const k of keys){
  if(typeof vars[k]!=="string" || /\$\{\{/.test(vars[k]) || vars[k].includes("REDACTED"))throw Error();
  if(k==="APP_ALLOW_NO_AUTH" && vars[k]!=="false")continue;
  values[k]=vars[k];
 }
 if(!values.APP_ADMIN_PASSWORD||!values.SETTINGS_ENCRYPTION_KEY)throw Error();
 if(Object.keys(vars).filter(k=>!k.startsWith("RAILWAY_")&&!keys.includes(k)&&k!=="PORT").length)throw Error();
 console.log("Mapped app settings",Object.keys(values).length,"including frontend settings",keys.filter(k=>k.startsWith("VITE_")).length,"non-empty",Object.values(values).filter(Boolean).length);
 values.FIELDNOTE_IMPORT_ID=randomBytes(16).toString("hex");
 fs.writeFileSync(folder+"/bindings.json",JSON.stringify(values),{flag:"wx",mode:0o600});
}
function snapshot(){
 const src=fs.readFileSync(__dirname+"/snapshot.cjs","utf8");
 if(src.includes("'"))throw Error("quote");
 const r=spawnSync("railway",["ssh","-s","fieldnote-assistant","-e","production","node -e '"+src+"'"],{cwd:linked,maxBuffer:112*1024*1024,encoding:"utf8",timeout:240000});
 const start=r.stdout.indexOf("FIELDNOTE_BEGIN:");
 const end=r.stdout.indexOf(":FIELDNOTE_END");
 console.log("Stream status",r.status,"length",r.stdout.length,"start",start>=0,"end",end>=0,"error",r.error?.code||"none");
 if(r.status||start<0||end<0)throw Error("Incomplete snapshot");
 const [digest,encoded]=r.stdout.slice(start+16,end).split(":");
 const bytes=Buffer.from(encoded,"base64");
 if(hash(bytes)!==digest)throw Error("Stream verification");
 const set=JSON.parse(gunzipSync(bytes).toString("utf8"));
 for (const f of set) {
   const data=Buffer.from(f.body,"base64");
   if(hash(data)!==f.hash ||!f.name.match(/^[A-Za-z0-9_-]+\.[a-zA-Z0-9]+$/))throw Error("manifest");
 }
 fs.mkdirSync(folder+"/source",{mode:0o700});
 for(const f of set)fs.writeFileSync(folder+"/source/"+f.name,Buffer.from(f.body,"base64"),{mode:0o600,flag:"wx"});
 console.log("Verified file count",set.length,"bytes",set.reduce((n,f)=>n+f.size,0));
}
function objects(){
const id=JSON.parse(fs.readFileSync(folder+"/bindings.json","utf8")).FIELDNOTE_IMPORT_ID;
if(!/^[0-9a-f]{32}$/.test(id))throw Error("Bad import ID");
const bucket="fieldnote-assistant-private/";
const run=(...args)=>spawnSync(repo+"/node_modules/.bin/wrangler",["r2","object",...args,"--remote"],{cwd:repo,encoding:"utf8",maxBuffer:4000000,timeout:90000});
if(process.argv[2]==="upload"){
 const manifest=JSON.parse(fs.readFileSync(folder+"/import.json","utf8"));
 const batches=manifest.pictures.map((p,i)=>{
   if(!/^[a-zA-Z0-9_-]+\.[A-Za-z0-9]+$/.test(p.name)||p.key!=="pictures/"+id+"/"+i)throw Error("Invalid picture");
   const file=folder+"/source/"+p.name;
   if(!fs.lstatSync(file).isFile() || hash(fs.readFileSync(file))!==p.sha256)throw Error("Invalid contents");
   return [p.key,file];
 });
 batches.push(["migration/"+id+"/data.json",folder+"/import.json"]);
 for(const [index,[key,file]] of batches.entries()){
   if(fs.existsSync(folder+"/ok-"+index)) continue;
   const r=run("put",bucket+key,"--file",file);
   if(r.status!==0){console.log("File",index+1,"failed",r.status,r.error?.code||"",/10000/.test(r.stderr)?"permission":"");process.exit(1)}
   fs.writeFileSync(folder+"/ok-"+index,"1",{mode:0o600});console.log("Uploaded",index+1,"of",batches.length);
 }
}else if(process.argv[2]==="report"){
 const r=run("get",bucket+"migration/"+id+"/result.json","--pipe");
 if(r.status!==0){console.log("No report yet",r.status,r.error?.code,(/not exist|not found|does not exist|NoSuchKey|ObjectNotFound|10007|404|notfound/i.test(r.stderr)?"missing object":"other"),r.stderr.match(/code: [0-9]+/g));process.exit(1)}
 const report=JSON.parse(r.stdout);
 if(!report.ok)process.exitCode=1;
 console.log("Result",report.ok,report.ok?[report.tables,report.rows,report.pictures,report.integrations,report.settings]:[report.phase,report.detail]);
}else throw Error("usage");

}
try {
  if(process.argv[2]==="capture"){
    if(!linked || !path.isAbsolute(linked) || fs.readdirSync(folder).length) throw Error("Invalid staging path");
    collect();
    snapshot();
  }else if(["upload","report"].includes(process.argv[2])){
    objects();
  }else throw Error("Expected capture, upload or report");
}catch{
  console.error("Transfer failed. Check the private directory, source link and login. No record contents printed.");
  process.exitCode=1;
}
