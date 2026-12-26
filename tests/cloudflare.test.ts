import { test } from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import twilio from "twilio";
import { applicationShell } from "../cloudflare/client-config.ts";
import { activate } from "../cloudflare/activate.ts";
import { saveTwilioConfig, getTwilioSecret, saveSendblueConfig, getSendblueSecret } from "../server/integrations.ts";
import { validateTwilioSignature } from "../server/twilio-service.ts";
import { bind, durableDatabase } from "../cloudflare/sqlite.ts";
import { Pictures } from "../cloudflare/pictures.ts";
import { initializeDatabase, seedDatabase } from "../server/db.ts";

function setup() {
  const db = new Database(":memory:");
  const storage = {
    transactionSync(fn: () => unknown) { return db.transaction(fn)(); },
    sql: {
      exec(sql: string, ...values: unknown[]) {
        const args = values.map(v => v instanceof ArrayBuffer ? Buffer.from(v) : v);
        let results: unknown[] = [];
        if (!args.length && /;\s*\S/.test(sql)) db.exec(sql);
        else {
          const st = db.prepare(sql);
          if (st.reader) results = st.all(...args);
          else st.run(...args);
        }
        return {
          toArray: () => results,
          one: () => { assert.equal(results.length,1); return results[0]; },
          next: () => ({ value: results[0] }),
        };
      },
    },
  } as unknown as DurableObjectStorage;
  const objects = new Map<string,ArrayBuffer>();
  const bucket = {
    async put(key: string, bytes: ArrayBuffer) {
      objects.set(key,bytes);
      return {size:bytes.byteLength};
    },
    async get(key: string) {
      const file = objects.get(key);
      return file && {size:file.byteLength,arrayBuffer:async () => file};
    },
    async delete(key: string) { objects.delete(key); },
  } as unknown as R2Bucket;
  return {storage, bucket, objects, db};
}

test("bindings skip literals, identifiers and comments, and preserve argument order", () => {
  const value = "a' OR 1=1";
  assert.deepEqual(bind(`SELECT '@t', "?", @t, ?, @t /* @unused */ -- ?`, [{t:value},[null]]),
    [`SELECT '@t', "?", ?, ?, ? /* @unused */ -- ?`,[value,null,value]]);
  assert.throws(() => bind("SELECT @t", [{}]),/Missing/);
  assert.throws(() => bind("SELECT ?", [1,2]),/Extra/);
});

test("wide lists stay parameterized and below the runtime limit", () => {
  const ids = Array.from({length:140},(_,i)=>String(i));
  const [sql,values] = bind("SELECT ? IN (" + ids.map(()=>"?").join() + ") AS found, ? AS tail",["125",...ids,9]);
  assert.equal(values.length,3);
  const db = new Database(":memory:");
  assert.deepEqual(db.prepare(sql).get(...values),{found:1,tail:9});
  db.close();
});

test("fresh SQL state takes the real schema and seed, and exceptions roll back", () => {
  const {storage, db} = setup();
  const adapter = durableDatabase(storage);
  initializeDatabase(adapter);
  seedDatabase(adapter);
  const count = () => adapter.prepare("SELECT count(*) AS n FROM todos").get() as {n:number};
  const n = count().n;
  assert.ok(n>0);
  assert.throws(adapter.transaction(() => {
    assert.equal(adapter.prepare("DELETE FROM todos").run().changes,n);
    throw new Error("abort");
  }),/abort/);
  assert.equal(count().n,n);
  db.close();
});

test("a failed upload survives reconstruction and the retry preserves all chunks", async () => {
  const {storage, bucket, objects, db} = setup();
  const failing = new Pictures(storage, {...bucket,put: async () => { throw new Error("offline"); }} as R2Bucket);
  const bytes = Buffer.alloc(5*1024*1024,14);
  failing.write("receipt",bytes);
  await assert.rejects(failing.flush(),/offline/);
  const recovered = new Pictures(storage,bucket);
  assert.deepEqual(await recovered.read("receipt"),bytes);
  await recovered.flush();
  assert.equal(objects.size,1);
  assert.deepEqual(await recovered.read("receipt"),bytes);
  recovered.remove("receipt");
  assert.equal(await recovered.read("receipt"),undefined);
  await recovered.flush();
  assert.equal(objects.size,0);
  db.close();
});

test("delayed uploads and replacements cannot resurrect a revoked picture", async () => {
  const {storage, bucket, objects, db} = setup();
  const pics = new Pictures(storage,bucket);
  pics.write("photo",Buffer.from("first"));
  const first = pics.flush();
  pics.write("photo",Buffer.from("replacement"));
  await first;
  await pics.flush();
  assert.equal(objects.size,1);
  assert.equal((await pics.read("photo"))?.toString(),"replacement");
  const pending = pics.read("photo");
  pics.remove("photo");
  assert.equal(await pending,undefined);
  await pics.flush();
  assert.equal(objects.size,0);
  db.close();
});

test("the app shell includes only the four public settings and escapes closing tags", () => {
  const env = {
    VITE_ALGOLIA_APPLICATION_ID: "test-app",
    VITE_ALGOLIA_SEARCH_API_KEY: "search-only",
    VITE_ALGOLIA_AGENT_ID: "agent",
    VITE_ALGOLIA_TODO_INDEX: "tasks</script>$&",
    ALGOLIA_ADMIN_API_KEY: "must-stay-private",
    VITE_UNRELATED: "private-too",
  };
  const html = applicationShell("<head></head>", env);
  const data = html.match(/id="fieldnote-client">([^<]+)<\/script>/)?.[1];
  assert.ok(data);
  assert.deepEqual(JSON.parse(data), {
    appId: "test-app", apiKey: "search-only", agentId: "agent", indexName: env.VITE_ALGOLIA_TODO_INDEX,
  });
  assert.throws(() => applicationShell("<head></head>", {}), /Incomplete/);
});

test("callback migration preserves the line and keys and accepts only current signatures", () => {
  const db=initializeDatabase(new Database(":memory:"));
  const previous="https://fieldnote-assistant-production.up.railway.app";
  const origin="https://assistant.ynatan.com";
  const original={...process.env};
  try {
    process.env.SETTINGS_ENCRYPTION_KEY="test-credential";
    process.env.NODE_ENV="production";
    const tw={accountSid:"AC"+"1".repeat(32),authToken:"test-only",fromPhone:"+12125550101",webhookBaseUrl:previous};
    const blue={apiKeyId:"test",apiSecret:"test-only",webhookSecret:"keep-this",fromPhone:tw.fromPhone,webhookBaseUrl:previous};
    db.exec("CREATE TABLE cf_state(key TEXT PRIMARY KEY,value TEXT NOT NULL)");
    saveTwilioConfig(db,tw);
    saveSendblueConfig(db,blue,{webhooksRegistered:true,autoTypingIndicator:true,autoMarkRead:false});
    assert.throws(()=>activate(db,origin),/verified/);
    db.exec("INSERT INTO cf_state VALUES ('verified','{}')");
    activate(db,origin);
    activate(db,origin);
    assert.deepEqual(getSendblueSecret(db),{...blue,webhookBaseUrl:origin});
    assert.deepEqual(getTwilioSecret(db),{...tw,webhookBaseUrl:origin});
    const path="/api/webhooks/twilio/status";
    const params={MessageSid:"fixture",MessageStatus:"delivered"};
    const signed=(host:string)=>twilio.getExpectedTwilioSignature(tw.authToken,host+path,params);
    assert.ok(validateTwilioSignature(tw,signed(origin),origin+path,params));
    assert.ok(!validateTwilioSignature(tw,signed(origin),origin+path,{...params,MessageStatus:"failed"}));
    assert.ok(!validateTwilioSignature(tw,signed("https://other.invalid"),origin+path,params));
    assert.ok(!validateTwilioSignature(tw,signed(previous),origin+path,params));
  } finally {
    for(const k of ["NODE_ENV","SETTINGS_ENCRYPTION_KEY"]) {
      if(original[k]===undefined)delete process.env[k];
      else process.env[k]=original[k];
    }
    db.close();
  }
});
