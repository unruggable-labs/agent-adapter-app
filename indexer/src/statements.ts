import type { DatabaseSync, StatementSync } from "node:sqlite";

/**
 * A prepared statement for this SQL on this connection, made once. The readers look things up by
 * key thousands of times a second (an identity, its card, its holder, for every row of a page),
 * and preparing the same text each time was a good part of the cost of each.
 */
const made = new WeakMap<DatabaseSync, Map<string, StatementSync>>();
export function statement(db: DatabaseSync, sql: string): StatementSync {
  let mine = made.get(db);
  if (!mine) made.set(db, (mine = new Map()));
  let s = mine.get(sql);
  if (!s) mine.set(sql, (s = db.prepare(sql)));
  return s;
}
