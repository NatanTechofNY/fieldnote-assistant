// Installed on the existing Railway volume as /data/fieldnote-standby-v1.cjs.
// No Fieldnote scheduler or writes to the application database in this process.
// Only the volume's owner can change modes. There is no HTTP control endpoint.
const {createRequire}=require("node:module");
const {readFileSync,existsSync}=require("node:fs");
const {createServer}=require("node:http");
const {request}=require("node:https");
const {createDecipheriv,createHash,timingSafeEqual}=require("node:crypto");
const {join}=require("node:path");
const appRequire=createRequire(join(process.cwd(),"package.json"));
const Database=appRequire("better-sqlite3");
const twilio=appRequire("twilio");
const origin="https://fieldnote-assistant-production.up.railway.app";
const host="assistant.ynatan.com";
const destination="https://"+host;
const marker=join(__dirname,"fieldnote-forward-v1");
const ready=()=>existsSync(marker)&&readFileSync(marker,"utf8").trim()===destination;
process.umask(0o077);
const source=new Database(join(__dirname,"assistant.db"),{readonly:true,fileMustExist:true});
function credential(provider) {
  const row=source.prepare("SELECT encrypted_secret FROM integration_settings WHERE provider=? AND status='connected'").get(provider);
  if(!row)return {};
  const [iv,tag,ciphertext]=row.encrypted_secret.split(".").map(s=>Buffer.from(s,"base64url"));
  const decoder=createDecipheriv("aes-256-gcm",createHash("sha256").update(process.env.SETTINGS_ENCRYPTION_KEY).digest(),iv);
  decoder.setAuthTag(tag);
  return JSON.parse(Buffer.concat([decoder.update(ciphertext),decoder.final()]).toString("utf8"));
}
const sb=credential("sendblue"),tw=credential("twilio");
source.close();
const queue=new Database(join(__dirname,"fieldnote-relay-v1.sqlite"));
queue.pragma("secure_delete = ON");
queue.exec("CREATE TABLE IF NOT EXISTS relay(id INTEGER PRIMARY KEY, url TEXT NOT NULL, type TEXT NOT NULL, signature TEXT, body BLOB NOT NULL)");
const counts=()=>queue.prepare("SELECT count(*) n FROM relay").get().n;
let busy=false;
async function flush(){
  if(busy || !ready())return;
  busy=true;
  try{
    for(let i=0;i<50;i++){
      const row=queue.prepare("SELECT * FROM relay ORDER BY id LIMIT 1").get();
      if(!row)break;
      const headers={"content-type":row.type};
      if(row.signature) headers["x-twilio-signature"]=row.signature;
      const response=await fetch(destination+row.url,{method:"POST",headers,body:row.body,redirect:"error",signal:AbortSignal.timeout(12000)});
      await response.arrayBuffer();
      // A rejected sender is a terminal decision. Retry outages, never a
      // malformed payload. Keep failed signature checks available for review.
      if(!response.ok && response.status!==400)break;
      queue.prepare("DELETE FROM relay WHERE id=?").run(row.id);
    }
  }catch{ /* No callback URLs, credentials, or payloads in logs. */ }
  finally{busy=false}
}
function same(a,b){
 if(!a||!b||typeof a!=="string"||typeof b!=="string")return false;
 const x=Buffer.from(a),y=Buffer.from(b);
 return x.length===y.length && timingSafeEqual(x,y);
}
async function receive(req,res,u) {
 const parts=[];let n=0;
 for await(const b of req){n+=b.length;if(n>1048576)return res.writeHead(413).end();parts.push(b)}
 const body=Buffer.concat(parts);
 const blue=u.pathname.startsWith("/api/webhooks/sendblue/");
 const signature=req.headers["x-twilio-signature"];
 let url=req.url;
 if(blue){
   if(!same(sb.webhookSecret,u.searchParams.get("token")))return res.writeHead(403).end();
   JSON.parse(body.toString("utf8"));
   url=u.pathname+"?token="+encodeURIComponent(sb.webhookSecret);
 }else{
   if(!tw.authToken||!signature||!twilio.validateRequest(tw.authToken,signature,origin+req.url,Object.fromEntries(new URLSearchParams(body.toString("utf8")))))return res.writeHead(403).end();
 }
 if(counts()>=5000)return res.writeHead(503).end();
 queue.prepare("INSERT INTO relay(url,type,signature,body) VALUES(?,?,?,?)").run(url,blue?"application/json":"application/x-www-form-urlencoded",blue?null:signature,body);
 if(blue)res.writeHead(200,{"content-type":"application/json"}).end('{"received":true}');
 else res.writeHead(200,{"content-type":"text/xml"}).end("<Response></Response>");
 void flush();
}
const server=createServer(async(req,res)=>{
  try{
    if(!req.url.startsWith("/")||req.url.startsWith("//"))return res.writeHead(400).end();
    const u=new URL(req.url,origin);
    if(u.origin!==origin)return res.writeHead(400).end();
    if(u.pathname==="/api/health" && !req.headers.cookie && !req.headers.authorization){
      return res.writeHead(200,{"content-type":"application/json","cache-control":"no-store"}).end(JSON.stringify({success:true,data:{ok:true,standby:true,forwarding:ready()}}));
    }
    if(req.method==="POST" && /^\/api\/webhooks\/(sendblue\/(inbound|status|line-blocked|line-assigned)|twilio\/(sms|status))$/.test(u.pathname)){
      return await receive(req,res,u);
    }
    if(!ready())return res.writeHead(503,{"content-type":"text/plain","retry-after":"30","cache-control":"no-store"}).end("Fieldnote is syncing. Please retry in a moment.");
    // Preserve old app URLs, cookies and shared links. Pin the upstream and
    // pass only needed client headers. Never forward client routing headers.
    const headers={};
    for(const name of ["content-type","content-length","accept","user-agent","cookie","authorization","if-none-match","accept-language","origin"]){
      if(req.headers[name])headers[name]=req.headers[name];
    }
    const upstream=request({hostname:host,port:443,path:req.url,method:req.method,headers},answer=>{
      const out={...answer.headers};delete out.connection;delete out["transfer-encoding"];
      res.writeHead(answer.statusCode||502,out);answer.pipe(res);
    });
    upstream.on("error",()=>{if(!res.headersSent)res.writeHead(502);res.end()});
    upstream.setTimeout(120000,()=>upstream.destroy());req.pipe(upstream);
  } catch {if(!res.headersSent)res.writeHead(400);res.end()}
});
setInterval(()=>void flush(),3000).unref();
server.listen(Number(process.env.PORT)||4174,"0.0.0.0");
