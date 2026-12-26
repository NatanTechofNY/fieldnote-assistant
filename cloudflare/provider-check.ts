import twilio from "twilio";
import { getTwilioSecret, saveTwilioConfig, getSendblueSecret, saveSendblueConfig } from "../server/integrations.ts";
import { validateTwilioSignature } from "../server/twilio-service.ts";
import { readSendblueInbound, verifySendblueWebhook } from "../server/sendblue-service.ts";
import { enqueueExternalEvent, claimExternalEvents } from "../server/event-ingestion.ts";
import type { Db } from "../server/types.ts";

// Preview only. Use reserved fictional numbers and ephemeral credentials. A
// rollback removes all of the test's settings and events before the next turn.
export function providerCheck(db:Db) {
  const rollback = new Error("probe finished");
  let passed=false;
  try {
    db.transaction(()=>{
      const secret=crypto.randomUUID();
      const url=process.env.PUBLIC_BASE_URL+"/api/webhooks/twilio/sms";
      const params={From:"+12125550101",MessageSid:crypto.randomUUID(),Body:"Sample"};
      const signature=twilio.getExpectedTwilioSignature(secret,url,params);
      saveTwilioConfig(db,{accountSid:"AC"+"0".repeat(32),authToken:secret,fromPhone:"+12125550102"});
      const sms=getTwilioSecret(db);
      if(!sms || !validateTwilioSignature(sms,signature,url,params) ||
        validateTwilioSignature(sms,signature,url,{...params,Body:"changed"})) throw rollback;
      saveSendblueConfig(db,{apiKeyId:"fixture",apiSecret:secret,fromPhone:"+12125550102",webhookSecret:secret},
        {webhooksRegistered:false,autoTypingIndicator:false,autoMarkRead:false});
      const blue=getSendblueSecret(db);
      const request=(token:string)=>({query:{token},get:()=>undefined});
      if(!blue || !verifySendblueWebhook(blue,request(secret)) || verifySendblueWebhook(blue,request("wrong"))) throw rollback;
      const payload={from_number:params.From,message_handle:params.MessageSid,content:"Sample",group_id:"test-group"};
      if(readSendblueInbound(payload).groupId!=="test-group") throw rollback;
      const enqueue=()=>enqueueExternalEvent(db,"sendblue",params.MessageSid,"sendblue.inbound",payload);
      const first=enqueue();
      const retry=enqueue();
      const claimed=claimExternalEvents(db,"sendblue");
      passed=!first.duplicate && retry.duplicate && first.id===retry.id && claimed.length===1 &&
        claimed[0].id===first.id && claimExternalEvents(db,"sendblue").length===0;
      throw rollback;
    })();
  } catch (error) {
    if (error!==rollback) throw error;
  }
  return passed && !getSendblueSecret(db) && !getTwilioSecret(db);
}
