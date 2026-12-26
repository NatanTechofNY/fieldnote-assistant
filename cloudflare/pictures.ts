import { randomUUID } from "node:crypto";
import type { PictureStorage } from "../server/picture-storage.ts";

// A versioned, private R2 key for each physical file. Never overwrite keys:
// a delayed delete or a retry cannot clobber a newer version. SQL keeps
// the bytes readable until R2 acknowledges the entire upload.
export class Pictures implements PictureStorage {
  private readonly store: DurableObjectStorage;
  private readonly bucket: R2Bucket;

  constructor(store: DurableObjectStorage, bucket: R2Bucket) {
    this.store = store;
    this.bucket = bucket;
    store.sql.exec(`
      CREATE TABLE IF NOT EXISTS cf_files (
        name TEXT PRIMARY KEY, object_key TEXT UNIQUE NOT NULL, bytes INTEGER NOT NULL,
        staged_at INTEGER NOT NULL, pending INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS cf_parts (
        object_key TEXT NOT NULL, part INTEGER NOT NULL, body BLOB NOT NULL,
        PRIMARY KEY(object_key, part)
      );
      CREATE TABLE IF NOT EXISTS cf_removals (object_key TEXT PRIMARY KEY);
    `);
  }

  size(name: string) {
    return this.store.sql.exec<{bytes:number}>("SELECT bytes FROM cf_files WHERE name=?", name).next().value?.bytes;
  }

  write(name: string, bytes: Buffer) {
    const key = "pictures/" + randomUUID();
    const sql = this.store.sql;
    this.store.transactionSync(() => {
      this.remove(name);
      sql.exec("INSERT INTO cf_files VALUES (?, ?, ?, ?, 1)", name, key, bytes.length, Date.now());
      for (let off = 0; off < bytes.length; off += 512 * 1024) {
        sql.exec("INSERT INTO cf_parts VALUES (?, ?, ?)", key, off, Uint8Array.from(bytes.subarray(off, off + 512 * 1024)).buffer);
      }
    });
  }

  private parts(key: string) {
    return Buffer.concat(this.store.sql.exec<{body:ArrayBuffer}>(
      "SELECT body FROM cf_parts WHERE object_key=? ORDER BY part", key,
    ).toArray().map(p => Buffer.from(p.body)));
  }

  async read(name: string) {
    const row = this.store.sql.exec<{object_key:string;pending:number;bytes:number}>(
      "SELECT object_key, pending, bytes FROM cf_files WHERE name=?", name,
    ).next().value;
    if (!row) return;
    if (row.pending) return this.parts(row.object_key);
    const file = await this.bucket.get(row.object_key);
    if (!file || file.size !== row.bytes) return;
    const bytes = Buffer.from(await file.arrayBuffer());
    // A delete while the bucket read was in flight must revoke the response.
    if (this.store.sql.exec("SELECT 1 FROM cf_files WHERE name=? AND object_key=?", name, row.object_key).next().value) return bytes;
  }

  remove(name: string) {
    const sql = this.store.sql;
    this.store.transactionSync(() => {
      sql.exec("INSERT OR IGNORE INTO cf_removals SELECT object_key FROM cf_files WHERE name=?", name);
      sql.exec("DELETE FROM cf_parts WHERE object_key IN (SELECT object_key FROM cf_files WHERE name=?)", name);
      sql.exec("DELETE FROM cf_files WHERE name=?", name);
    });
  }

  sweep(graceMs: number) {
    const files = this.store.sql.exec<{name:string}>(`
      SELECT name FROM cf_files WHERE staged_at <= ?
      AND NOT EXISTS (SELECT 1 FROM attachments WHERE file_name=cf_files.name)
    `, Date.now() - graceMs).toArray();
    for (const file of files) this.remove(file.name);
    return files.length;
  }

  async flush() {
    const sql = this.store.sql;
    const uploads = sql.exec<{object_key:string;bytes:number}>(
      "SELECT object_key,bytes FROM cf_files WHERE pending=1 ORDER BY staged_at LIMIT 5",
    ).toArray();
    for (const {object_key: key, bytes} of uploads) {
      const body = this.parts(key);
      if (!body.length || body.length !== bytes) continue;
      const result = await this.bucket.put(key, Uint8Array.from(body).buffer);
      if (!result || result.size !== bytes) throw new Error("Incomplete picture upload");
      this.store.transactionSync(() => {
        sql.exec("UPDATE cf_files SET pending=0 WHERE object_key=?", key);
        sql.exec("DELETE FROM cf_parts WHERE object_key=?", key);
      });
    }
    for (const {object_key: key} of sql.exec<{object_key:string}>("SELECT object_key FROM cf_removals LIMIT 20").toArray()) {
      await this.bucket.delete(key);
      sql.exec("DELETE FROM cf_removals WHERE object_key=?", key);
    }
  }
}
