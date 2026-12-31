import type { DatabaseSync } from "node:sqlite";
import { Kept, statement } from "./statements.js";
import type { Address, Hex } from "viem";
import type { Collection } from "./collection.js";
import { compactSource, type Card, type CardSources } from "./images.js";
import type { TrustBase } from "./trustbase.js";

/**
 * What the chain says around each record, kept: who holds the controlling token, the bound
 * contract's name, trust base and collection document, the token's card, and whether a
 * referenced transaction exists. The adapter never emits these, so the view worker reads them
 * (views.ts) and writes them here. Pages read them from here and nothing else - no request, and
 * no page view, reads the chain.
 *
 * They live in the network's SQLite file beside the event log (eventlog.ts), in their own
 * tables, so a restart starts warm instead of re-reading the registry. Like the log they are
 * only a copy of the chain: deleting them costs re-reads, never data. Without a database (tests,
 * the in-memory demo) the same store runs in memory.
 */

export interface HolderFact {
  /** The address that passes the adapter's control check today, where that is one address. */
  holder: Address | null;
  /** True when the controlling token has no holder (burned or never minted); null where not a token. */
  ownerless: boolean | null;
  at: number;
}

export interface ContractFacts {
  trustBase: TrustBase | null;
  name: string | null;
  collection: Collection | null;
  at: number;
}

export interface CardFact {
  sources?: CardSources;
  /** What the card was resolved from (token, standard, agent URI): a changed key is a stale card. */
  key: string;
  card: Card | null;
  at: number;
  /**
   * For a card whose registration file couldn't be fetched: how long to wait, from `at`, before
   * trying again. It doubles with each failure. Kept with the card, because kept only in memory
   * every restart forgot it and fetched every pending card again at once - ten thousand requests
   * to other people's servers after each deploy.
   */
  wait?: number;
}

/**
 * What deciding whether a card is due takes, without the card: the worker asks this of every
 * identity on every pass, and the card itself - a name, a description, often a whole picture
 * inline - is most of what the indexing process used to hold in memory.
 */
export interface CardMeta {
  key: string;
  at: number;
  /** A card was found (as opposed to "looked, and there is none"). */
  hasCard: boolean;
  /** The registration file couldn't be fetched last time. */
  pending: boolean;
  /** Which URI lookups have an answer stored: undefined sources is "an earlier build's row". */
  hasSources: boolean;
  tokenUri: boolean;
  agentUri: boolean;
  /** The wait before a pending card is tried again; null when none was stored. */
  wait: number | null;
}

const metaOf = (f: CardFact): CardMeta => ({
  key: f.key, at: f.at, hasCard: f.card !== null, pending: !!f.card?.agentMetadataPending,
  hasSources: f.sources !== undefined, tokenUri: !!f.sources && "tokenUri" in f.sources, agentUri: !!f.sources && "agentUri" in f.sources,
  wait: f.wait ?? null,
});

/** Cards read back from the file that are kept in memory: the ones a batch is working on, a page is showing. */
const RECENT_CARDS = 2_000;
const RECENT_HOLDERS = 20_000;

export interface TxRefFact {
  found: boolean;
  at: number;
}

/**
 * What the worker has been told to read again and hasn't yet: the collection watcher's marks
 * (watch.ts) and the reads the RPC didn't answer. Kept in the file, because the watcher's
 * checkpoint is: a mark that lived only in memory was lost by a restart while the checkpoint had
 * already moved past the event behind it, so the record kept its old holder until its token
 * moved again.
 */
export interface Dirty {
  /** Records whose holder should be read again. */
  holders: Set<Hex>;
  /** Records whose card should be fetched again. */
  cards: Set<Hex>;
  /** Contracts whose facts (trust base, name, collection document) should be read again. */
  contracts: Set<Address>;
}

/** A Set that is also rows in a table: adding and deleting write through. */
class StoredSet<T extends string> extends Set<T> {
  private put: ((key: T) => void) | null = null;
  private drop: ((key: T) => void) | null = null;
  /** `have` is what the table held; `put` and `drop` write a row and remove one. */
  static of<T extends string>(have: T[], put: (key: T) => void, drop: (key: T) => void): StoredSet<T> {
    const s = new StoredSet<T>(have);
    s.put = put;
    s.drop = drop;
    return s;
  }
  override add(key: T): this {
    if (!this.has(key)) {
      super.add(key);
      this.put?.(key);
    }
    return this;
  }
  override delete(key: T): boolean {
    if (!super.delete(key)) return false;
    this.drop?.(key);
    return true;
  }
}

/** Bumped when a stored shape changes. An older set of tables is dropped and read again. */
const SCHEMA = "1";

/**
 * What the worker has read around the identities, to whoever only reads it: the holder of an
 * identity's controller, a contract's facts, an identity's card, whether a cited transaction
 * exists. AdvisoryStore answers from memory; SqlAdvisories from the same tables, by key.
 */
export interface AdvisoryRead {
  holder(ubid: Hex): HolderFact | null;
  contract(address: Address): ContractFacts | null;
  card(ubid: Hex): CardFact | null;
  /** What a stored card was resolved from, without reading the card. */
  keyOfCard(ubid: Hex): string | null;
  txRef(hash: Hex): TxRefFact | null;
}

/** The advisories read from the chain's file, a row at a time. Nothing here writes. */
export class SqlAdvisories implements AdvisoryRead {
  private readonly holders: Kept<Hex, HolderFact | null>;
  private readonly contracts: Kept<string, ContractFacts | null>;
  private readonly cards: Kept<Hex, CardFact | null>;

  constructor(private readonly db: DatabaseSync) {
    // What was read lately, until the file changes (statements.ts Kept).
    this.holders = new Kept(db, 20_000);
    this.contracts = new Kept(db, 5_000);
    this.cards = new Kept(db, 20_000);
  }

  holder(ubid: Hex): HolderFact | null {
    return this.holders.get(ubid, () => this.readHolder(ubid));
  }

  contract(address: Address): ContractFacts | null {
    return this.contracts.get(address.toLowerCase(), () => this.readContract(address));
  }

  card(ubid: Hex): CardFact | null {
    return this.cards.get(ubid, () => this.readCard(ubid));
  }

  keyOfCard(ubid: Hex): string | null {
    return this.card(ubid)?.key ?? null;
  }

  private readHolder(ubid: Hex): HolderFact | null {
    const r = statement(this.db, "SELECT holder, ownerless, at FROM advisory_holders WHERE ubid = ?").get(ubid) as { holder: Address | null; ownerless: number | null; at: number } | undefined;
    return r ? { holder: r.holder, ownerless: r.ownerless === null ? null : r.ownerless === 1, at: r.at } : null;
  }

  private readContract(address: Address): ContractFacts | null {
    const r = statement(this.db, "SELECT trust_base, name, collection, at FROM advisory_contracts WHERE address = ?").get(address.toLowerCase()) as { trust_base: string | null; name: string | null; collection: string | null; at: number } | undefined;
    return r ? { trustBase: r.trust_base === null ? null : (JSON.parse(r.trust_base) as TrustBase), name: r.name, collection: r.collection === null ? null : (JSON.parse(r.collection) as Collection), at: r.at } : null;
  }

  private readCard(ubid: Hex): CardFact | null {
    const r = statement(this.db, "SELECT key, card, at, sources FROM advisory_cards WHERE ubid = ?").get(ubid) as { key: string; card: string | null; at: number; sources: string | null } | undefined;
    return r ? { key: r.key, card: r.card === null ? null : (JSON.parse(r.card) as Card), at: r.at, ...(r.sources ? { sources: JSON.parse(r.sources) as CardSources } : {}) } : null;
  }

  txRef(hash: Hex): TxRefFact | null {
    const r = statement(this.db, "SELECT found, at FROM advisory_txrefs WHERE hash = ?").get(hash.toLowerCase()) as { found: number; at: number } | undefined;
    return r ? { found: r.found === 1, at: r.at } : null;
  }
}

export class AdvisoryStore implements AdvisoryRead {
  private readonly holders = new Map<Hex, HolderFact>();
  private readonly contracts = new Map<Address, ContractFacts>();
  /**
   * The cards. With a file they are in the file: here is what scheduling needs of each (`index`)
   * and the few read back lately (`recent`). Without one - a test, the demo - they are all here.
   */
  private readonly cards = new Map<Hex, CardFact>();
  private readonly index = new Map<Hex, CardMeta>();
  /** The holders: in the file with one, with the few read lately here (null is "read, and there is none"); all here without. */
  private readonly recentHolders = new Map<Hex, HolderFact | null>();
  private holderTotal = 0;
  private readonly recent = new Map<Hex, CardFact>();
  private readonly txRefs = new Map<Hex, TxRefFact>();
  private watchCheckpoint: bigint | null = null;
  /** What is waiting to be read again (see Dirty). The worker reads these sets and empties them as reads land. */
  dirty: Dirty = { holders: new Set(), cards: new Set(), contracts: new Set() };
  /** Records whose holder, and nothing else, is to be read again: the one-off reconciliation (rereadHolders). */
  reread: Set<Hex> = new Set();
  private rereadLabel: string | null = null;
  /** Called inside a write's transaction with the holders it wrote: the read model's rows follow (readmodel.ts). */
  onHolders: ((holders: Map<Hex, HolderFact>) => void) | null = null;
  /** Likewise the cards it wrote, and the contracts whose name (their own or their collection's) changed. */
  onNames: ((cards: Iterable<Hex>, contracts: Address[]) => void) | null = null;

  constructor(private readonly db: DatabaseSync | null = null) {
    if (!db) return;
    const version = (() => {
      try {
        return (db.prepare("SELECT value FROM advisory_meta WHERE key = 'schema'").get() as { value: string } | undefined)?.value;
      } catch {
        return undefined;
      }
    })();
    if (version !== undefined && version !== SCHEMA) {
      db.exec("DROP TABLE IF EXISTS advisory_holders; DROP TABLE IF EXISTS advisory_contracts; DROP TABLE IF EXISTS advisory_cards; DROP TABLE IF EXISTS advisory_txrefs; DROP TABLE IF EXISTS advisory_meta;");
    }
    db.exec(`
      CREATE TABLE IF NOT EXISTS advisory_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS advisory_holders (ubid TEXT PRIMARY KEY, holder TEXT, ownerless INTEGER, at INTEGER NOT NULL) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS advisory_contracts (address TEXT PRIMARY KEY, trust_base TEXT, name TEXT, collection TEXT, at INTEGER NOT NULL) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS advisory_cards (ubid TEXT PRIMARY KEY, key TEXT NOT NULL, card TEXT, at INTEGER NOT NULL) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS advisory_txrefs (hash TEXT PRIMARY KEY, found INTEGER NOT NULL, at INTEGER NOT NULL) WITHOUT ROWID;
    `);
    db.exec("CREATE TABLE IF NOT EXISTS advisory_dirty (kind TEXT NOT NULL, key TEXT NOT NULL, PRIMARY KEY (kind, key)) WITHOUT ROWID");
    const put = db.prepare("INSERT OR IGNORE INTO advisory_dirty (kind, key) VALUES (?, ?)");
    const drop = db.prepare("DELETE FROM advisory_dirty WHERE kind = ? AND key = ?");
    const stored = <T extends string>(kind: string) =>
      StoredSet.of<T>((db.prepare("SELECT key FROM advisory_dirty WHERE kind = ?").all(kind) as { key: T }[]).map((r) => r.key), (key) => void put.run(kind, key), (key) => void drop.run(kind, key));
    this.dirty = { holders: stored<Hex>("holder"), cards: stored<Hex>("card"), contracts: stored<Address>("contract") };
    this.reread = stored<Hex>("reread");
    this.rereadLabel = (db.prepare("SELECT value FROM advisory_meta WHERE key = 'holders_reread'").get() as { value: string } | undefined)?.value ?? null;
    // Additive migration: never invalidate the existing cards to add URI provenance.
    const cardColumns = db.prepare("PRAGMA table_info(advisory_cards)").all() as { name: string }[];
    if (!cardColumns.some((c) => c.name === "sources")) db.exec("ALTER TABLE advisory_cards ADD COLUMN sources TEXT");
    if (!cardColumns.some((c) => c.name === "wait")) db.exec("ALTER TABLE advisory_cards ADD COLUMN wait INTEGER");
    db.prepare("INSERT OR REPLACE INTO advisory_meta (key, value) VALUES ('schema', ?)").run(SCHEMA);

    const parse = <T>(text: string | null): T | null => (text === null ? null : (JSON.parse(text) as T));
    // The holders stay in the file, one per identity: how many there are is all that is read.
    this.holderTotal = (db.prepare("SELECT COUNT(*) AS n FROM advisory_holders").get() as { n: number }).n;
    for (const r of db.prepare("SELECT address, trust_base, name, collection, at FROM advisory_contracts").all() as { address: Address; trust_base: string | null; name: string | null; collection: string | null; at: number }[]) {
      this.contracts.set(r.address, { trustBase: parse<TrustBase>(r.trust_base), name: r.name, collection: parse<Collection>(r.collection), at: r.at });
    }
    // What scheduling needs of each card, worked out by SQLite a row at a time: the cards stay in the file.
    for (const r of db.prepare(
      `SELECT ubid, key, at, card IS NOT NULL AS has_card, COALESCE(json_extract(card, '$.agentMetadataPending'), 0) AS pending,
              sources IS NOT NULL AS has_sources, json_type(sources, '$.tokenUri') IS NOT NULL AS token_uri, json_type(sources, '$.agentUri') IS NOT NULL AS agent_uri, wait
       FROM advisory_cards`,
    ).iterate() as Iterable<{ ubid: Hex; key: string; at: number; has_card: number; pending: number; has_sources: number; token_uri: number; agent_uri: number; wait: number | null }>) {
      this.index.set(r.ubid, { key: r.key, at: r.at, hasCard: r.has_card === 1, pending: r.pending === 1, hasSources: r.has_sources === 1, tokenUri: r.token_uri === 1, agentUri: r.agent_uri === 1, wait: r.wait });
    }
    for (const r of db.prepare("SELECT hash, found, at FROM advisory_txrefs").all() as { hash: Hex; found: number; at: number }[]) {
      this.txRefs.set(r.hash, { found: r.found === 1, at: r.at });
    }
    const cp = db.prepare("SELECT value FROM advisory_meta WHERE key = 'watch_checkpoint'").get() as { value: string } | undefined;
    this.watchCheckpoint = cp ? BigInt(cp.value) : null;
  }

  holder(ubid: Hex): HolderFact | null {
    if (!this.db) return this.holders.get(ubid) ?? null;
    const had = this.recentHolders.get(ubid);
    if (had !== undefined) return had;
    const r = statement(this.db, "SELECT holder, ownerless, at FROM advisory_holders WHERE ubid = ?").get(ubid) as { holder: Address | null; ownerless: number | null; at: number } | undefined;
    const fact = r ? { holder: r.holder, ownerless: r.ownerless === null ? null : r.ownerless === 1, at: r.at } : null;
    if (this.recentHolders.size >= RECENT_HOLDERS) this.recentHolders.delete(this.recentHolders.keys().next().value!);
    this.recentHolders.set(ubid, fact);
    return fact;
  }

  /** The UBIDs that have a holder reading: for working out, once, which identities have none. Not kept. */
  heldUbids(): Set<Hex> {
    if (!this.db) return new Set(this.holders.keys());
    return new Set((this.db.prepare("SELECT ubid FROM advisory_holders").all() as { ubid: Hex }[]).map((r) => r.ubid));
  }

  contract(address: Address): ContractFacts | null {
    return this.contracts.get(address.toLowerCase() as Address) ?? null;
  }

  card(ubid: Hex): CardFact | null {
    if (!this.db) return this.cards.get(ubid) ?? null;
    if (!this.index.has(ubid)) return null;
    const had = this.recent.get(ubid);
    if (had) return had;
    const r = statement(this.db, "SELECT key, card, at, sources, wait FROM advisory_cards WHERE ubid = ?").get(ubid) as { key: string; card: string | null; at: number; sources: string | null; wait: number | null } | undefined;
    if (!r) return null;
    const fact: CardFact = { key: r.key, card: r.card === null ? null : (JSON.parse(r.card) as Card), at: r.at, ...(r.sources ? { sources: JSON.parse(r.sources) as CardSources } : {}), ...(r.wait !== null ? { wait: r.wait } : {}) };
    this.remember(ubid, fact);
    return fact;
  }

  /**
   * Cards stored before a long `data:` address was cut down (images.ts compactSource): a few
   * rewritten per call, in key order, until every row has been looked at once. Returns how many
   * rows it rewrote; nothing more is looked for after the pass (a restart looks again, and finds
   * the rows short). The pages freed are used again by the file; it doesn't get smaller on disk.
   */
  compactSources(take = 20): number {
    if (!this.db || this.compactedTo === null) return 0;
    const rows = this.db.prepare("SELECT ubid, sources FROM advisory_cards WHERE ubid > ? AND length(CAST(sources AS BLOB)) > 4096 ORDER BY ubid LIMIT ?").all(this.compactedTo, take) as { ubid: Hex; sources: string }[];
    if (rows.length === 0) {
      this.compactedTo = null;
      return 0;
    }
    let rewritten = 0;
    const put = this.db.prepare("UPDATE advisory_cards SET sources = ? WHERE ubid = ?");
    for (const r of rows) {
      this.compactedTo = r.ubid;
      try {
        const sources = JSON.parse(r.sources) as CardSources;
        if (typeof sources.tokenUri !== "string") continue;
        const small = compactSource(sources.tokenUri);
        if (small === sources.tokenUri) continue;
        put.run(JSON.stringify({ ...sources, tokenUri: small }), r.ubid);
        this.recent.delete(r.ubid);
        rewritten++;
      } catch {
        // A row that can't be read is left as it is.
      }
    }
    return rewritten;
  }
  /** Where the pass above has got to; null once it is done. */
  private compactedTo: string | null = "";

  /** What scheduling needs of a card, from memory: its key, its age, whether its lookups were answered. */
  cardMeta(ubid: Hex): CardMeta | null {
    return this.index.get(ubid) ?? null;
  }

  keyOfCard(ubid: Hex): string | null {
    return this.index.get(ubid)?.key ?? null;
  }

  /** One card's picture, for saving a copy of it, without keeping the card. */
  cardImage(ubid: Hex): string | null {
    if (!this.db) return this.cards.get(ubid)?.card?.image ?? null;
    if (!this.index.get(ubid)?.hasCard) return null;
    return (statement(this.db, "SELECT json_extract(card, '$.image') AS image FROM advisory_cards WHERE ubid = ?").get(ubid) as { image: string | null } | undefined)?.image ?? null;
  }

  private remember(ubid: Hex, fact: CardFact): void {
    this.recent.delete(ubid);
    if (this.recent.size >= RECENT_CARDS) this.recent.delete(this.recent.keys().next().value!);
    this.recent.set(ubid, fact);
  }

  txRef(hash: Hex): TxRefFact | null {
    return this.txRefs.get(hash.toLowerCase() as Hex) ?? null;
  }

  /** How many identities have a holder reading - the worker's first-pass progress. */
  get holderCount(): number {
    return this.db ? this.holderTotal : this.holders.size;
  }

  /** The last block the collection watcher scanned (watch.ts), or null before its first scan. */
  get watchedTo(): bigint | null {
    return this.watchCheckpoint;
  }

  /** One batch of readings, written together. */
  write(batch: {
    holders?: Map<Hex, HolderFact>;
    contracts?: Map<Address, ContractFacts>;
    cards?: Map<Hex, CardFact>;
    txRefs?: Map<Hex, TxRefFact>;
    watchedTo?: bigint;
    /** Marks that go in with the checkpoint that passed the events behind them, or not at all. */
    marks?: Dirty;
  }): void {
    for (const [k, v] of batch.holders ?? []) {
      if (this.db) {
        this.recentHolders.delete(k);
        if (this.recentHolders.size >= RECENT_HOLDERS) this.recentHolders.delete(this.recentHolders.keys().next().value!);
        this.recentHolders.set(k, v);
      } else this.holders.set(k, v);
    }
    const renamed: Address[] = [];
    for (const [k, v] of batch.contracts ?? []) {
      const key = k.toLowerCase() as Address;
      const had = this.contracts.get(key);
      if (!had || had.name !== v.name || had.collection?.name !== v.collection?.name) renamed.push(key);
      this.contracts.set(key, v);
    }
    const named = () => { if (batch.cards?.size || renamed.length) this.onNames?.(batch.cards?.keys() ?? [], renamed); };
    for (const [k, v] of batch.cards ?? []) {
      this.index.set(k, metaOf(v));
      if (this.db) this.remember(k, v);
      else this.cards.set(k, v);
    }
    for (const [k, v] of batch.txRefs ?? []) this.txRefs.set(k.toLowerCase() as Hex, v);
    if (batch.watchedTo !== undefined) this.watchCheckpoint = batch.watchedTo;
    const db = this.db;
    if (!db) {
      if (batch.holders?.size) this.onHolders?.(batch.holders);
      named();
      return this.mark(batch.marks);
    }
    const json = (v: unknown) => (v === null ? null : JSON.stringify(v));
    db.exec("BEGIN");
    try {
      const h = db.prepare("INSERT OR REPLACE INTO advisory_holders (ubid, holder, ownerless, at) VALUES (?, ?, ?, ?)");
      for (const [k, v] of batch.holders ?? []) h.run(k, v.holder, v.ownerless === null ? null : v.ownerless ? 1 : 0, v.at);
      const c = db.prepare("INSERT OR REPLACE INTO advisory_contracts (address, trust_base, name, collection, at) VALUES (?, ?, ?, ?, ?)");
      for (const [k, v] of batch.contracts ?? []) c.run(k.toLowerCase(), json(v.trustBase), v.name, json(v.collection), v.at);
      const d = db.prepare("INSERT OR REPLACE INTO advisory_cards (ubid, key, card, at, sources, wait) VALUES (?, ?, ?, ?, ?, ?)");
      for (const [k, v] of batch.cards ?? []) d.run(k, v.key, json(v.card), v.at, json(v.sources ?? null), v.wait ?? null);
      const t = db.prepare("INSERT OR REPLACE INTO advisory_txrefs (hash, found, at) VALUES (?, ?, ?)");
      for (const [k, v] of batch.txRefs ?? []) t.run(k.toLowerCase(), v.found ? 1 : 0, v.at);
      if (batch.holders?.size) {
        this.holderTotal = (statement(db, "SELECT COUNT(*) AS n FROM advisory_holders").get() as { n: number }).n;
        this.onHolders?.(batch.holders);
      }
      named();
      this.mark(batch.marks);
      if (batch.watchedTo !== undefined) db.prepare("INSERT OR REPLACE INTO advisory_meta (key, value) VALUES ('watch_checkpoint', ?)").run(batch.watchedTo.toString());
      db.exec("COMMIT");
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
  }

  private mark(d?: Dirty) {
    if (!d) return;
    for (const u of d.holders) this.dirty.holders.add(u);
    for (const u of d.cards) this.dirty.cards.add(u);
    for (const a of d.contracts) this.dirty.contracts.add(a);
  }

  /**
   * Queue every one of these records for a fresh holder read, once per `label`: asked again with
   * the same label (the setting left in place across restarts) it does nothing. True when queued.
   */
  rereadHolders(label: string, ubids: Iterable<Hex>): boolean {
    if (this.rereadLabel === label) return false;
    const db = this.db;
    db?.exec("BEGIN");
    try {
      for (const u of ubids) this.reread.add(u);
      db?.prepare("INSERT OR REPLACE INTO advisory_meta (key, value) VALUES ('holders_reread', ?)").run(label);
      db?.exec("COMMIT");
    } catch (e) {
      db?.exec("ROLLBACK");
      throw e;
    }
    this.rereadLabel = label;
    return true;
  }

  /** Many marks at once (a re-read of everything after a gap): one transaction, not one each. */
  markAll(d: Dirty): void {
    this.write({ marks: d });
  }
}
