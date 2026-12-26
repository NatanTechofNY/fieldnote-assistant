import type { Db } from "../server/types.ts";

type Binding = string | number | null | ArrayBuffer;
type Bindings = Record<string, Binding>;
const parameters = /'(?:''|[^'])*'|"(?:""|[^"])*"|--[^\n]*|\/\*[\s\S]*?\*\/|@[a-zA-Z_]\w*|\?/g;

// Fieldnote's SQL uses positional ? and named @key parameters. Never substitute
// data into SQL. Skip literal text, identifiers and comments while scanning.
export function bind(statement: string, args: unknown[]): [string, Binding[]] {
  args = args.flat();
  const names: string[] = [];
  const positional: Binding[] = [];
  for (const value of args) {
    if (value && typeof value === "object" && !(value instanceof ArrayBuffer) && !ArrayBuffer.isView(value)) continue;
    positional.push(value as Binding);
  }
  const named = args.find(a => a && typeof a === "object" && !(a instanceof ArrayBuffer) && !ArrayBuffer.isView(a)) as Bindings | undefined;
  let index = 0;
  const sql = statement.replace(parameters, token => {
    if (token === "?") { names.push(""); return token; }
    if (!token.startsWith("@")) return token;
    names.push(token.slice(1));
    return "?";
  });
  const values = names.map(key => {
    const value = key ? named?.[key] : positional[index++];
    if (value === undefined) throw new Error("Missing SQL binding " + key);
    return value;
  });
  if (index !== positional.length) throw new Error("Extra SQL binding");
  if (values.length <= 100) return [sql, values];

  // The attachment/memory list endpoints can exceed the 100-bind limit.
  // An IN list of text IDs can instead be passed as a single JSON array.
  let offset = 0;
  const packed: Binding[] = [];
  const compact = sql.replace(/\bIN\s*\(\s*\?(?:\s*,\s*\?)+\s*\)|'(?:''|[^'])*'|"(?:""|[^"])*"|--[^\n]*|\/\*[\s\S]*?\*\/|\?/gi, token => {
    if (token === "?") { packed.push(values[offset++]); return token; }
    if (!/^IN/i.test(token)) return token;
    const size = token.split("?").length - 1;
    packed.push(JSON.stringify(values.slice(offset, offset + size)));
    offset += size;
    return "IN (SELECT value FROM json_each(?))";
  });
  return [compact, packed];
}

export function durableDatabase(storage: DurableObjectStorage): Db {
  const { sql } = storage;
  function prepare(source: string) {
    function execute(args: unknown[]) {
      const [query, params] = bind(source, args);
      try {
        return sql.exec(query, ...params);
      } catch (error) {
        if (error instanceof Error && /constraint failed/i.test(error.message)) {
          Object.assign(error, { code: "SQLITE_CONSTRAINT" });
        }
        throw error;
      }
    }
    return {
      all: (...args: unknown[]) => execute(args).toArray(),
      get: (...args: unknown[]) => execute(args).next().value,
      run: (...args: unknown[]) => {
        execute(args).toArray();
        return { changes: sql.exec("SELECT changes() AS n").one().n };
      },
    };
  }
  // Keep the runtime boundary small. Unsupported better-sqlite3 operations
  // fail rather than being silently emulated by non-transactional operations.
  return {
    name: "fieldnote-durable",
    prepare,
    exec(source: string) { sql.exec(source).toArray(); },
    transaction: (fn: (...args: unknown[]) => unknown) =>
      (...args: unknown[]) => storage.transactionSync(() => fn(...args)),
  } as unknown as Db;
}
