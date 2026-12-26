import { decryptSecret, encryptSecret } from "../server/integrations.ts";
import { USER_ID, type Db } from "../server/types.ts";

// Patch only the two callback origins in the verified copy. Leave existing
// credentials, connection state, line selection and webhook secrets intact.
export function activate(db: Db, origin:string, previous:string) {
  if (origin!=="https://assistant.ynatan.com" || previous!=="https://fieldnote-assistant-production.up.railway.app")
    throw new Error("Unexpected service origin");
  db.transaction(()=>{
    if (db.prepare("SELECT 1 FROM cf_state WHERE key='activated'").get()) return;
    if (!db.prepare("SELECT 1 FROM cf_state WHERE key='verified'").get()) throw new Error("No verified import");
    const rows=db.prepare(`SELECT provider,encrypted_secret,config_json FROM integration_settings
      WHERE user_id=? AND provider IN ('sendblue','twilio') AND status='connected'`).all(USER_ID) as {
      provider:string;encrypted_secret:string;config_json:string
    }[];
    for (const row of rows) {
      const stored=decryptSecret<Record<string,unknown>>(row.encrypted_secret);
      const display=JSON.parse(row.config_json);
      if ([stored.webhookBaseUrl,display.webhookBaseUrl].some(url=>url!==origin && url!==previous)) {
        throw new Error("Unexpected callback origin");
      }
      const result=db.prepare(`UPDATE integration_settings SET encrypted_secret=?,config_json=?,updated_at=?
        WHERE user_id=? AND provider=?`).run(
        encryptSecret({...stored,webhookBaseUrl:origin}),JSON.stringify({...display,webhookBaseUrl:origin}),
        new Date().toISOString(),USER_ID,row.provider);
      if(result.changes!==1) throw new Error("Could not update callbacks");
    }
    db.prepare("INSERT INTO cf_state VALUES ('activated',?)").run(new Date().toISOString());
  })();
}
