import { DatabaseSync } from "node:sqlite";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import type { Address, Hex } from "viem";
import { SqlAdvisories } from "./advisories.js";
import { ENS_CHAIN_ID, SqlEns } from "./ens.js";
import type { OrderKey } from "./projection.js";
import { Tables } from "./readmodel.js";
import type { ChainStatus } from "./runtime.js";
import type { ServedChain } from "./server.js";
import { SqlStore } from "./sqlstore.js";
import { SqlTokens } from "./tokens.js";
import { ViewReader } from "./views.js";

/**
 * A chain, for a process that only answers requests: everything the API reads (service.ts,
 * server.ts), from the chain's SQLite file and nothing else. No fold, no worker, no RPC. The
 * indexing process writes the file - the log, the advisories, the token lists, the read model's
 * rows (readmodel.ts) - and this reads it, so it starts as fast as a file opens and a restart of
 * one process is not an outage of the other.
 *
 * Two things cross the other way, as rows, because the processes share nothing else:
 *   - what the API would like read (a card that is out of date, the names of the tokens on a
 *     page): `Requests`, which the worker takes and acts on;
 *   - how the indexing is going (its status, what is wrong): `reportStatus`, which the API shows.
 */

/** Requests from the API to the worker: a kind and a key, kept until taken. Bounded, so a crawl can't pile them up. */
export class Requests {
  private static readonly MOST = 2000;

  constructor(private readonly db: DatabaseSync) {
    db.exec("CREATE TABLE IF NOT EXISTS api_requests (kind TEXT NOT NULL, key TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (kind, key)) WITHOUT ROWID");
  }

  /** Ask. Asking again for the same thing is the same request. Never throws: a request that can't be left is one not made. */
  ask(kind: string, key: string): void {
    try {
      if ((this.db.prepare("SELECT COUNT(*) AS n FROM api_requests").get() as { n: number }).n >= Requests.MOST) return;
      this.db.prepare("INSERT OR IGNORE INTO api_requests (kind, key, at) VALUES (?, ?, ?)").run(kind, key, Date.now());
    } catch {
      // The writer has the file for a moment, or it is read-only here: the page still answers.
    }
  }

  /** Take up to `most` requests of a kind, oldest first: they are the caller's to act on now. */
  take(kind: string, most: number): string[] {
    const rows = this.db.prepare("SELECT key FROM api_requests WHERE kind = ? ORDER BY at LIMIT ?").all(kind, most) as { key: string }[];
    if (rows.length === 0) return [];
    const drop = this.db.prepare("DELETE FROM api_requests WHERE kind = ? AND key = ?");
    for (const r of rows) drop.run(kind, r.key);
    return rows.map((r) => r.key);
  }
}

/** An ENS token or name the API would like read now (ens.ts), and how it is written as a request's key. */
export type EnsWant = { token: [Address, string] } | { name: string };
const ensKeyOf = (what: EnsWant) => ("name" in what ? `n:${what.name}` : `t:${what.token[0].toLowerCase()}:${what.token[1]}`);
function ensWantOf(key: string): EnsWant | null {
  if (key.startsWith("n:")) return { name: key.slice(2) };
  const m = /^t:(0x[0-9a-f]{40}):(\d{1,78})$/.exec(key);
  return m ? { token: [m[1] as Address, m[2]] } : null;
}

/** A status older than this means the indexing process has stopped saying how it is. */
const STATUS_STALE_MS = 90_000;

/**
 * Beside a chain's file: its status (JSON, replaced whole every few seconds) and the requests
 * (a small SQLite file both processes open). Neither is in the chain's own file, because every
 * commit there tells a reader the file has changed and to forget what it kept (statements.ts) -
 * and these change all the time while the registry doesn't.
 */
export const statusFile = (path: string) => `${path}.status.json`;
export const requestsFile = (path: string) => `${path}.requests`;

/** The indexing process says how the chain is, for the API to show. */
export function reportStatus(path: string, status: ChainStatus, problems: string[]): void {
  const file = statusFile(path);
  writeFileSync(`${file}.tmp`, JSON.stringify({ status, problems, at: Date.now() }));
  renameSync(`${file}.tmp`, file); // whole or not at all: a reader never sees half of it
}

export function readStatus(path: string): { status: ChainStatus; problems: string[]; at: number } | null {
  try {
    return JSON.parse(readFileSync(statusFile(path), "utf8")) as { status: ChainStatus; problems: string[]; at: number };
  } catch {
    return null; // not there yet: the indexing process hasn't started on this file
  }
}

export interface ChainFile {
  slug: string;
  label: string;
  host?: string;
  testnet?: boolean;
  chainId: bigint;
  adapter: Address;
  upgradeBlock?: bigint | null;
}

/** Open a chain's file for serving. `timeOf` is for tests; a chain's block times are in its `blocks` table. */
export function openChain(info: ChainFile, path: string, opts: { timeOf?: (order: OrderKey) => number | null; now?: () => number } = {}): ServedChain {
  const db = new DatabaseSync(path);
  // The indexing process writes this file; wait for it rather than fail a request.
  db.exec("PRAGMA busy_timeout = 10000");
  const asked = new DatabaseSync(requestsFile(path));
  asked.exec("PRAGMA busy_timeout = 2000");
  const store = new SqlStore(db, info.chainId, info.adapter.toLowerCase() as Address, info.upgradeBlock ?? null);
  const views = new ViewReader(store, new SqlAdvisories(db));
  const requests = new Requests(asked);
  views.cardRequested = (id) => requests.ask("card", id.ubid);
  const ens = info.chainId === ENS_CHAIN_ID ? { read: new SqlEns(db), want: (what: EnsWant) => requests.ask("ens", ensKeyOf(what)) } : undefined;
  if (ens) views.ens = ens.read;
  const tokens = new SqlTokens(db, (address, ids) => { for (const id of ids) requests.ask("token", `${address}:${id}`); });
  const now = opts.now ?? Date.now;

  // Block times never change once known, so they are kept as they are read.
  const times = new Map<bigint, number>();
  const timeOf = opts.timeOf ?? ((order: OrderKey): number | null => {
    const had = times.get(order.blockNumber);
    if (had !== undefined) return had;
    const row = db.prepare("SELECT timestamp FROM blocks WHERE number = ?").get(Number(order.blockNumber)) as { timestamp: number | null } | undefined;
    if (row?.timestamp == null) return null;
    if (times.size > 200_000) times.clear();
    times.set(order.blockNumber, row.timestamp);
    return row.timestamp;
  });

  const silent = (at: number) => `the indexing process hasn't reported for ${Math.round((now() - at) / 1000)} seconds; serving what it had stored`;
  return {
    slug: info.slug,
    label: info.label,
    host: info.host,
    testnet: info.testnet ?? false,
    chainId: info.chainId,
    adapter: info.adapter,
    store,
    views,
    tokens,
    readModel: new Tables(db),
    ...(ens ? { ens } : {}),
    db,
    timeOf,
    status(): ChainStatus {
      const s = readStatus(path);
      if (!s) return { state: "syncing", syncedTo: null, head: null, lastSyncAt: null, error: "the indexing process hasn't reported yet" };
      return now() - s.at > STATUS_STALE_MS ? { ...s.status, state: s.status.state === "paused" ? "paused" : "stalled", error: silent(s.at) } : s.status;
    },
    problems(): string[] {
      const s = readStatus(path);
      if (!s) return ["the indexing process hasn't reported yet"];
      return now() - s.at > STATUS_STALE_MS ? [silent(s.at)] : s.problems;
    },
  };
}

/** The worker's side: what the API asked for since last time, handed to whoever reads cards and token names. */
export function takeRequests(requests: Requests, act: { card(ubid: Hex): void; tokens(address: Address, ids: bigint[]): void; ens?(what: EnsWant): void }): void {
  if (act.ens) for (const key of requests.take("ens", 50)) { const what = ensWantOf(key); if (what) act.ens(what); }
  for (const ubid of requests.take("card", 100)) act.card(ubid as Hex);
  const byAddress = new Map<Address, bigint[]>();
  for (const key of requests.take("token", 500)) {
    const [address, id] = key.split(":") as [Address, string];
    byAddress.set(address, [...(byAddress.get(address) ?? []), BigInt(id)]);
  }
  for (const [address, ids] of byAddress) act.tokens(address, ids);
}
