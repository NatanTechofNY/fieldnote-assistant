import "./agent-files.ts";
import { applicationShell, type ClientBindings } from "./client-config.ts";
import { activate } from "./activate.ts";
import { providerCheck } from "./provider-check.ts";
import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import { handleAsNodeRequest } from "cloudflare:node";
import { resolve4, resolve6 } from "node:dns/promises";
import { setHostResolver } from "../server/public-fetch.ts";
import { createApp } from "../server/app.ts";
import { initializeDatabase, loadStoreCatalog, seedDatabase } from "../server/db.ts";
import { pictureStores } from "../server/picture-storage.ts";
import { dropUnadoptedAttachments, sweepOrphanedAttachmentFiles } from "../server/attachments.ts";
import { nextExternalEventAvailableAt } from "../server/event-ingestion.ts";
import { GROUP_SETTLE_MS, runWorkerOnce } from "../server/worker.ts";
import { durableDatabase } from "./sqlite.ts";
import { Pictures } from "./pictures.ts";
import { importBackup, type ImportEnvironment } from "./import.ts";

interface Env extends ImportEnvironment, ClientBindings {
  FIELDNOTE_STAGE: "preview" | "staged" | "production";
  ASSISTANT: DurableObjectNamespace<Fieldnote>;
  ASSETS: Fetcher;
  PICTURES: R2Bucket;
  APP_ADMIN_PASSWORD: string;
  PUBLIC_BASE_URL: string;
}

const minute = 60_000;
const previewBlocked = /^\/api\/(?:integrations\/[^/]+\/(?:connect|test|poll)|admin\/(?:algolia|agent-studio)|webhooks)(?:\/|$)/i;

export class Fieldnote extends DurableObject<Env> {
  private readonly db = durableDatabase(this.ctx.storage);
  private readonly pictures = new Pictures(this.ctx.storage, this.env.PICTURES);
  private readonly search;
  private readonly port: number = 0;
  private activeUntil = 0;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const preview = env.FIELDNOTE_STAGE === "preview";
    if (!env.APP_ADMIN_PASSWORD || env.APP_ADMIN_PASSWORD !== process.env.APP_ADMIN_PASSWORD) {
      throw new Error("An administrator password is required");
    }
    if (env.FIELDNOTE_STAGE !== "production") {
      // One deployment per isolate. No provider requests, even if a future
      // route forgets to check the preview policy.
      globalThis.fetch = async () => { throw new Error("Network disabled in preview"); };
    } else {
      setHostResolver(async host => {
        const records = await Promise.allSettled([resolve4(host), resolve6(host)]);
        return records.flatMap(r => r.status === "fulfilled" ? r.value : []);
      });
    }
    pictureStores.set(this.db, this.pictures);
    const sql = ctx.storage.sql;
    const storageType = preview ? "preview" : "private";
    ctx.storage.transactionSync(() => {
      sql.exec("CREATE TABLE IF NOT EXISTS cf_state (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
      if (!sql.exec("SELECT 1 FROM cf_state WHERE key='schema-v1'").next().value) {
        initializeDatabase(this.db);
        loadStoreCatalog(this.db);
        if (preview) seedDatabase(this.db);
        sql.exec("INSERT INTO cf_state VALUES ('schema-v1', ?)", storageType);
      }
    });
    if (sql.exec("SELECT value FROM cf_state WHERE key='schema-v1'").one().value !== storageType) {
      throw new Error("Mismatched storage environment");
    }
    if (env.FIELDNOTE_STAGE === "production" && (!env.FIELDNOTE_IMPORT_ID || !sql.exec("SELECT 1 FROM cf_state WHERE key='verified'").next().value)) {
      throw new Error("Unverified production database");
    }
    // Opening the application also recovers interrupted indexing jobs. Keep
    // the imported snapshot byte-for-byte stable while Railway is authoritative.
    if (env.FIELDNOTE_STAGE === "staged") return;
    if (!preview) {
      if(!this.ctx.id.equals(env.ASSISTANT.idFromName(env.FIELDNOTE_IMPORT_ID!))) throw new Error("Inactive snapshot");
      activate(this.db, env.PUBLIC_BASE_URL);
    }
    const {app,search} = createApp({db:this.db,serveStatic:false,
      algolia: env.FIELDNOTE_STAGE !== "production" ? {client:null} : undefined, corsOrigin:process.env.PUBLIC_BASE_URL});
    this.search = search;
    if (preview) {
      // These fixed synthetic checks run behind the normal session gate.
      app.post("/_preview/providers", (_req,res) => {
        res.json({passed:providerCheck(this.db)});
      });
      app.post("/_preview/status", (_req,res) => {
        const tick = sql.exec("SELECT value FROM cf_state WHERE key='last-tick'").next().value?.value;
        res.json({tick});
      });
      app.post("/_preview/picture", async (_req, res) => {
        const name = "probe-" + crypto.randomUUID();
        const sample = Buffer.alloc(540000, 21);
        try {
          this.pictures.write(name, sample);
          await this.pictures.flush();
          const row = sql.exec("SELECT object_key, pending FROM cf_files WHERE name=?", name).one();
          const content = await this.pictures.read(name);
          this.pictures.remove(name);
          await this.pictures.flush();
          const removed = !await env.PICTURES.head(String(row.object_key));
          res.json({passed: row.pending === 0 && content?.equals(sample) && removed});
        } finally {
          if (this.pictures.size(name) !== undefined) this.pictures.remove(name);
        }
      });
    }
    // Only requests that passed Fieldnote's authentication middleware can
    // reach the Vite shell. /p/*, webhooks and API 404s stay in Express.
    app.get("/{*splat}", (req,res) => {
      if (!res.locals.authenticated) return res.sendStatus(404);
      res.setHeader("x-fieldnote-asset", "1");
      return res.status(204).end();
    });
    const listener = app.listen(0);
    const addr = listener.address();
    if (!addr || typeof addr === "string") throw new Error("HTTP server unavailable");
    this.port = addr.port;
  }

  private async wake(at: number) {
    const current = await this.ctx.storage.getAlarm();
    if (current === null || at < current) await this.ctx.storage.setAlarm(at);
  }

  async statusReport():Promise<Record<string,boolean|number>> {
    const tick = this.ctx.storage.sql.exec("SELECT value FROM cf_state WHERE key='last-tick'").next().value?.value;
    const verified = this.ctx.storage.sql.exec("SELECT value FROM cf_state WHERE key='verified'").next().value?.value;
    const activation = this.ctx.storage.sql.exec("SELECT value FROM cf_state WHERE key='activated'").next().value?.value;
    const active = this.env.FIELDNOTE_STAGE === "production";
    const alarm = await this.ctx.storage.getAlarm();
    return {
      ok: !!verified && (active ? !!activation && !!alarm : !activation && !alarm),
      activated: !!activation, alarm: !!alarm, tick: !!tick,
      tickAge: tick ? Math.round((Date.now()-Date.parse(String(tick)))/1000) : -1,
      ...(verified ? JSON.parse(String(verified)) : {}),
    };
  }

  async loadStagedCopy() {
    if (this.env.FIELDNOTE_STAGE !== "staged") throw new Error("Import disabled");
    await importBackup(this.db, this.env);
  }

  async fetch(req: Request): Promise<Response> {
    if (this.env.FIELDNOTE_STAGE === "staged") return new Response(null,{status:404});
    const url = new URL(req.url);
    if (this.env.FIELDNOTE_STAGE === "preview" && previewBlocked.test(url.pathname)) {
      return Response.json({success:false,error:"Provider access is disabled in preview"},{status:403});
    }
    const res = await handleAsNodeRequest(this.port, req);
    if (this.env.FIELDNOTE_STAGE === "production" || (
      res.status < 400 && url.pathname !== "/api/health" && url.pathname !== "/login" &&
      !url.pathname.startsWith("/p/") && (req.headers.has("cookie") || req.headers.has("authorization"))
    )) {
      this.activeUntil = Date.now() + 5 * minute;
      await this.wake(Date.now() + (req.method === "POST" && url.pathname !== "/_preview/status" ? 100 : minute));
    }
    return res;
  }

  async alarm() {
    if (this.env.FIELDNOTE_STAGE === "staged" || !this.search) return;
    // Persist the next tick before awaiting any provider. A single object's
    // alarm handler cannot run in parallel with itself.
    if (this.env.FIELDNOTE_STAGE === "production" || Date.now() < this.activeUntil) {
      await this.ctx.storage.setAlarm(Date.now() + minute);
    }
    const preview = this.env.FIELDNOTE_STAGE === "preview";
    const disabled = async (): Promise<never> => { throw new Error("Provider disabled in preview"); };
    await runWorkerOnce(this.db, this.search, {
      groupSettleMs:GROUP_SETTLE_MS, memorySweeps:true,
      ...(preview ? {sendSms:disabled, runSmsAgent:disabled, pollGranola:async () => ({fetched:0,queued:0})} : {}),
    });
    dropUnadoptedAttachments(this.db);
    sweepOrphanedAttachmentFiles(this.db);
    await this.pictures.flush();
    const next = nextExternalEventAvailableAt(this.db, ["twilio","sendblue"]);
    if (next) await this.wake(Math.max(Date.now() + 500, Date.parse(next)));
    this.ctx.storage.sql.exec("INSERT OR REPLACE INTO cf_state VALUES ('last-tick',?)", new Date().toISOString());
  }
}

// A named service binding, never the Worker's public fetch entry point. It can
// run only the pinned import. It accepts no data and returns no records.
export class PrivateImport extends WorkerEntrypoint<Env> {
  async fetch(request:Request) {
    const env=this.env;
    if(request.method!=="POST" || !env.FIELDNOTE_IMPORT_ID || env.FIELDNOTE_STAGE==="preview") {
      return new Response(null,{status:404});
    }
    const stub=env.ASSISTANT.getByName(env.FIELDNOTE_IMPORT_ID);
    const path=new URL(request.url).pathname;
    if (path==="/state") return Response.json(await stub.statusReport());
    if (path!=="/import" || env.FIELDNOTE_STAGE!=="staged") return new Response(null,{status:404});
    await stub.loadStagedCopy();
    return new Response(null,{status:204});
  }
}

export default {
  async fetch(request: Request, env: Env) {
    const url = new URL(request.url);
    if (env.FIELDNOTE_STAGE !== "preview" && (env.FIELDNOTE_STAGE !== "production" || url.hostname !== "assistant.ynatan.com")) {
      return new Response("Not found", {status:404});
    }
    if (!env.APP_ADMIN_PASSWORD) return new Response("Unavailable", {status:503});
    const headers = new Headers(request.headers);
    headers.delete("forwarded");
    headers.delete("x-forwarded-host");
    headers.set("x-forwarded-proto", url.protocol.slice(0,-1));
    headers.set("x-forwarded-for", request.headers.get("cf-connecting-ip") || "unknown");
    const stub = env.ASSISTANT.getByName(env.FIELDNOTE_STAGE === "preview" ? "owner" : env.FIELDNOTE_IMPORT_ID!);
    let result = await stub.fetch(new Request(request,{headers,redirect:"manual"}));
    if (result.status === 204 && result.headers.get("x-fieldnote-asset") === "1") {
      const asset = url.pathname.startsWith("/assets/") ? url : new URL("/index.html", url);
      result = await env.ASSETS.fetch(new Request(asset, {method: request.method}));
      if (env.FIELDNOTE_STAGE === "production" && request.method === "GET" &&
          result.ok && result.headers.get("content-type")?.startsWith("text/html")) {
        const body = applicationShell(await result.text(), env);
        const shellHeaders = new Headers(result.headers);
        for (const name of ["content-length", "content-encoding", "etag", "last-modified"]) {
          shellHeaders.delete(name);
        }
        result = new Response(body, {status: result.status, headers: shellHeaders});
      }
    }
    const response = new Response(result.body, result);
    response.headers.set("X-Robots-Tag","noindex, nofollow");
    response.headers.set("Cache-Control","private, no-store");
    return response;
  },
} satisfies ExportedHandler<Env>;
