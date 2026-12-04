import {test} from "node:test";
import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {sql} from "kysely";
import {createDb} from "../src/db/client.ts";

test("declared Kysely read types match PostgreSQL and the configured pg parsers", {skip: !process.env.DATABASE_URL}, async () => {
  const source = await readFile(new URL("../src/db/types.ts", import.meta.url), "utf8");
  // The contract uses named interfaces with top-level fields. Reject any new, unsupported shape.
  const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
  const definitions = new Map(Array.from(code.matchAll(/export interface (\w+) \{([\s\S]*?)^\}/gm),
    ([, name, body]) => [name!, body!]));
  const declarations = (name: string) => {
    const body = definitions.get(name);
    assert.ok(body, "Unknown declaration " + name);
    return body.split(";").map(field => field.trim()).filter(Boolean);
  };
  const handle = createDb(process.env.DATABASE_URL!, 1);
  try {
    const catalog = await sql<{table_name: string; column_name: string; udt_name: string; nullable: boolean; relkind: string}>`
      SELECT n.nspname || '.' || c.relname AS table_name, a.attname AS column_name,
             coalesce(base.typname, t.typname) AS udt_name,
             NOT (a.attnotnull OR t.typnotnull) AS nullable, c.relkind
      FROM pg_catalog.pg_class c
      JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid
      JOIN pg_catalog.pg_type t ON t.oid = a.atttypid
      LEFT JOIN pg_catalog.pg_type base ON base.oid = t.typbasetype
      WHERE n.nspname IN ('platform','identity','catalog','inventory','purchasing','sales','treasury','ledger')
        AND c.relkind IN ('r','p','v','m') AND a.attnum > 0 AND NOT a.attisdropped
    `.execute(handle.db);
    const existing = new Map(catalog.rows.map(row => [row.table_name + "." + row.column_name, row]));
    const parserTypes: Record<string, string> = {
      text: "string", uuid: "string", inet: "string", date: "string", numeric: "string", int8: "string",
      int2: "number", int4: "number", bool: "boolean", timestamptz: "Date", jsonb: "unknown", _text: "string[]",
    };
    const mismatches: string[] = [];
    for (const entry of declarations("Database")) {
      const table = /^"([\w.]+)":\s*(\w+)$/.exec(entry);
      assert.ok(table, entry);
      for (const field of declarations(table[2]!)) {
        const match = /^(\w+):\s*([\s\S]+)$/.exec(field);
        assert.ok(match, field);
        const column = table[1] + "." + match[1];
        const row = existing.get(column);
        if (!row) {
          mismatches.push(column + " is missing");
          continue;
        }
        const readType = match[2]!.replace(/^Generated<([\s\S]+)>$/, "$1");
        const members = readType.split("|").map(t => t.trim()).filter(Boolean);
        const scalar = members.filter(t => t !== "null").map(t => /^"[^"]*"$/.test(t) ? "string" : t);
        const expected = parserTypes[row.udt_name];
        if (!expected || scalar.length === 0 || scalar.some(t => t !== expected))
          mismatches.push(column + ": " + readType + " vs " + row.udt_name);
        // PostgreSQL does not infer non-null constraints for view expressions. JSON unknown already includes null.
        if (["r", "p"].includes(row.relkind) && expected !== "unknown" &&
            members.includes("null") !== row.nullable)
          mismatches.push(column + ": unexpected nullability (" + row.nullable + ")");
      }
    }
    assert.deepEqual(mismatches, []);
  } finally {
    await handle.close();
  }
});
