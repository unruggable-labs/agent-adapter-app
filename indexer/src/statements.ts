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

/**
 * Whether the file has changed under this connection. SQLite counts the commits other
 * connections make (`PRAGMA data_version`); `epoch` is a number that goes up when that count has
 * moved. Asking SQLite costs about what a lookup costs, so it is asked at most every
 * `FRESH_MS`: what a reader keeps can be that far behind the file, and no further.
 */
let FRESH_MS = 100;
/** Tests write and read in the same instant: they ask every time. */
export function setFreshnessInterval(ms: number): void {
  FRESH_MS = ms;
}

const watched = new WeakMap<DatabaseSync, { version: number; epoch: number; askedAt: number }>();
export function epoch(db: DatabaseSync): number {
  const now = Date.now();
  let w = watched.get(db);
  if (w && now - w.askedAt < FRESH_MS) return w.epoch;
  const version = (statement(db, "PRAGMA data_version").get() as { data_version: number }).data_version;
  if (!w) watched.set(db, (w = { version, epoch: 0, askedAt: now }));
  else {
    if (version !== w.version) w.epoch++;
    w.version = version;
    w.askedAt = now;
  }
  return w.epoch;
}

/**
 * What a reader has read lately, kept until the file changes: the identities, cards and holders
 * on a popular page are asked for again and again, and each was a query and a decode every time.
 * Bounded - past `most` entries it starts again - and emptied the moment `epoch` moves, so it
 * never answers with a row older than the file. What it hands out is shared: nobody may change it.
 */
export class Kept<K, V> {
  private readonly map = new Map<K, V>();
  private at = -1;

  constructor(
    private readonly db: DatabaseSync,
    private readonly most: number,
  ) {}

  get(key: K, read: () => V): V {
    const now = epoch(this.db);
    if (now !== this.at) {
      this.map.clear();
      this.at = now;
    }
    if (this.map.has(key)) return this.map.get(key)!;
    const value = read();
    if (this.map.size >= this.most) this.map.clear();
    this.map.set(key, value);
    return value;
  }
}
