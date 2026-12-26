import { build } from "vite";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const target=".cf-build/private-dist";
const frontend=["VITE_ALGOLIA_APPLICATION_ID","VITE_ALGOLIA_AGENT_ID","VITE_ALGOLIA_SEARCH_API_KEY","VITE_ALGOLIA_TODO_INDEX"];
async function compile() {
  const secrets=JSON.parse(readFileSync(process.argv[2],"utf8"));
  for(const name of frontend) {
    if(!secrets[name]) throw new Error();
    process.env[name]=secrets[name];
  }
  await build({mode:"production",envDir:false,build:{outDir:target},logLevel:"silent"});
  const text=readdirSync(join(target,"assets")).filter(x=>x.endsWith(".js"))
    .map(x=>readFileSync(join(target,"assets",x),"utf8")).join("\n");
  for(const key of frontend) if(!text.includes(secrets[key])) throw new Error();
  const publicValues=frontend.map(key=>secrets[key]);
  for(const [key,value] of Object.entries(secrets)) {
    if(!value || publicValues.includes(value) || !/KEY|PASSWORD|TOKEN|SECRET/.test(key)) continue;
    if(text.includes(value)) throw new Error();
  }
  console.log("Verified client configuration. No backend-only credentials found in the private client bundle.");
}
compile().catch(()=>{console.error("Private build or credential separation check failed");process.exitCode=1;});
