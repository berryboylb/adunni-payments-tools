/// <reference types="node" />
// A small D1 stand-in backed by Node's built-in SQLite, with the real migrations applied in order.
// Tests therefore run the actual SQL in repo.ts, not a mock of it.
import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

type Param = string | number | null;

export function sqliteD1(): D1Database & { raw: DatabaseSync } {
  const raw = new DatabaseSync(":memory:");
  const dir = new URL("../migrations/", import.meta.url);
  for (const file of readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()) {
    raw.exec(readFileSync(new URL(file, dir), "utf8"));
  }

  const statement = (sql: string, params: Param[]) => ({
    bind: (...next: Param[]) => statement(sql, next),
    first: async <T>(col?: string) => {
      const row = raw.prepare(sql).get(...params) as Record<string, unknown> | undefined;
      if (!row) return null;
      return (col ? row[col] : { ...row }) as T;
    },
    all: async <T>() => ({
      results: raw.prepare(sql).all(...params).map((r) => ({ ...r })) as T[],
      success: true,
      meta: {},
    }),
    run: async () => {
      const r = raw.prepare(sql).run(...params);
      return { results: [], success: true, meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } };
    },
  });

  const db = { prepare: (sql: string) => statement(sql, []), raw };
  return db as unknown as D1Database & { raw: DatabaseSync };
}
