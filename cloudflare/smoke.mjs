// Only known, isolated targets. Never run this script against a production account.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { createHash, randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";

const remote = process.argv[2] === "--remote";
const origin = remote ? "https://fieldnote-preview.natanyagudayev.workers.dev" : "http://127.0.0.1:8792";
const password = readFileSync(process.env.FIELDNOTE_PREVIEW_PASSWORD_FILE || homedir()+"/.config/fieldnote/fieldnote-preview-password.txt","utf8").trim();
let cookie = "";
let calls = 0;

async function check(path, status = 200, method = "GET", data, anonymous = false) {
  const url = new URL(path, origin);
  assert.equal(url.origin, origin);
  const headers = {};
  if (!anonymous && cookie) headers.cookie = cookie;
  const body = !data || data instanceof URLSearchParams ? data : JSON.stringify(data);
  if (typeof body === "string") headers["content-type"] = "application/json";
  const result = await fetch(url, { method, body, headers, redirect: "manual", signal:AbortSignal.timeout(20000) });
  assert.equal(result.status, status, method + " " + url.pathname.split("/").slice(0,3).join("/") + " returned " + result.status + " (wanted " + status + ")");
  calls++;
  return result;
}
async function api(path, status, method, data) {
  const result = await check("/api/" + path, status, method, data);
  const json = await result.json();
  assert.ok(json.success);
  return json.data;
}
const login = new URLSearchParams({password, next:"/"});
await check("/api/health");
await check("/",302);
await check("/login");
await check("/assets/missing.js",302);
await check("/api/todos",401);
await check("/api/webhooks/twilio/sms",403,"POST");
await check("/login",401,"POST",new URLSearchParams({password:"wrong"}));
const receipt = await check("/login",302,"POST",login);
const session = receipt.headers.get("set-cookie") || "";
assert.ok(session.includes("HttpOnly") && (!remote || session.includes("Secure")));
cookie = session.split(";")[0];
const document = await (await check("/")).text();
const assets = [...document.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)];
assert.ok(assets.length >= 2);
for (const [,path] of assets) {
  const response = await check(path);
  assert.ok(!response.headers.get("content-type")?.includes("text/html"));
  assert.ok((await response.arrayBuffer()).byteLength > 100);
}
console.log("Login, API protection, webhooks and application assets passed");
for (const route of ["categories","life-areas","todos","memories","reminders","overview","integrations","attachments","conversations/channels","pages","insights","digest-briefs"]) {
  await api(route);
}
console.log("Dashboard, settings and collection reads passed");
const marker = "Rehearsal" + randomUUID().slice(0,8);
const task = await api("todos",201,"POST",{title:marker,priority:"high"});
assert.equal((await api("todos/"+task.id)).todo.title,marker);
const memory = await api("memories",201,"POST",{kind:"note",title:marker,content:"Sample note"});
const result = await api("search?q="+marker);
assert.ok(result.counts.todo && result.counts.memory);
const reminder = await api("reminders",201,"POST",{todo_id:task.id,slot:"primary",reminder_at:new Date(Date.now()+86400000).toISOString()});
assert.equal(reminder.todo_id,task.id);
await api("reminders/"+reminder.id,200,"DELETE");
await api("memories/"+memory.id,200,"DELETE");
await api("todos/"+task.id,200,"PATCH",{priority:"low"});
await api("todos/"+task.id,200,"DELETE");
await check("/api/todos/"+task.id,404);
console.log("Task edits, notes, search, reminders and deletes passed");
await api("agent/context",200,"POST",{text:marker});
const chat = await api("chat",200,"POST",{content:"create todo: Chat"+marker});
assert.equal(chat.action,"create_todo");
assert.deepEqual(chat.messages.slice(-3).map(m=>m.role),["user","tool","assistant"]);
const created = (await api("todos")).find(t=>t.title==="Chat"+marker);
assert.ok(created);
await api("todos/"+created.id,200,"DELETE");
await check("/api/integrations/twilio/connect",403,"POST");
await check("/api/integrations/sendblue/test",403,"POST");
console.log("Local chat, tool writes, context and disabled provider routes passed");
const poll = await api("pages",201,"POST",{title:"Dinner",audience:"shared",blocks:[{type:"poll",text:"Where?",items:["Pizza","Tacos"]}]});
const path = new URL(poll.url).pathname;
if (remote) assert.equal(new URL(poll.url).origin, origin);
await check(path,200,"GET",undefined,true);
const vote = new URLSearchParams({block:poll.blocks[0].id,name:"Preview",option:"o"+createHash("sha1").update("pizza").digest("hex").slice(0,6)});
await check(path+"/vote",303,"POST",vote,true);
const results=await api("pages/"+poll.id+"/results");
assert.deepEqual(results[0].leaders,["Pizza"]);
await api("pages/"+poll.id,200,"DELETE");
await check(path,404,"GET",undefined,true);
const owner = await api("pages",201,"POST",{template:"today"});
const ownerPath = new URL(owner.url).pathname;
await check(ownerPath,303,"GET",undefined,true);
await check(ownerPath,200);
await api("pages/"+owner.id,200,"DELETE");
console.log("Poll voting, restricted pages and revocation passed");
if (!process.argv.includes("--basic")) {
  await check("/_preview/status",401,"POST",undefined,true);
  const providers=await (await check("/_preview/providers",200,"POST")).json();
  assert.equal(providers.passed,true);
  console.log("Encrypted test settings, provider signatures, group parsing and duplicate delivery checks passed");
  const start = Date.now();
  const storage = await (await check("/_preview/picture",200,"POST")).json();
  assert.equal(storage.passed,true);
  let tick = 0;
  for (let attempt=0; attempt<20 && tick<start-1000; attempt++) {
    await sleep(1000);
    tick = Date.parse((await (await check("/_preview/status",200,"POST")).json()).tick || "1970-01-01");
  }
  assert.ok(tick>=start-1000);
  console.log("Private picture storage, deletion and alarm passed");
}
await check("/logout",302,"POST");
await check("/api/todos",401);
console.log("Session revocation passed.",calls,"HTTP responses verified.");
