import type { DatabaseSync } from "node:sqlite";
import type { Address, Hex } from "viem";
import type { AdvisoryStore, HolderFact } from "./advisories.js";
import { encode } from "./codec.js";
import { epoch } from "./statements.js";
import type { AttestationRecord, IdentityState, OrderKey, ProjectionStore } from "./projection.js";
import { AttestationType } from "./ubid.js";

/**
 * The identities as a table, so a list can be asked for instead of worked out.
 *
 * The fold keeps every identity in memory (projection.ts), and a list used to copy them all,
 * filter, sort, and hand back twenty-five: work in proportion to the registry for every page of
 * every visitor. Here each identity is also a row with the columns lists filter and order by, kept
 * in the chain's SQLite file beside the log, and a page is an indexed query for the UBIDs on it.
 * What a row of the answer says still comes from the store and the advisories, as before - this
 * decides which rows, not what is in them.
 *
 * A row is rewritten when its identity changes:
 *   - an event touched it (the store says which, `drainTouched`) - before the next query reads;
 *   - its holder was read (the advisory store's write, in the same transaction).
 * A stamp says which log the table was built from. A start that finds another log than the one
 * stamped - a crash between an event and its row, a re-index, a reorg - builds the table again.
 * And `reconcile` walks the rows a few at a time against the store, rewriting any that differ and
 * saying so: the backstop for a change nothing reported, and the evidence that there are none.
 *
 * This is the first table of the read model. The rest of what a page shows follows it here, and
 * then nothing a request needs is in the indexing process's memory.
 */

/** Bumped when a column or its meaning changes: the table is dropped and built again. */
const SCHEMA = "7";

export type Registration = "registered" | "counterfactual" | "unclaimed";
export const registrationOf = (i: IdentityState): Registration => (i.agentIds.length > 0 ? "registered" : i.claimed ? "counterfactual" : "unclaimed");

export interface IdentityFilter {
  standards?: number[];
  /** Any of these; "claimed" is every identity a counterfactual registration was applied to, minted since or not. */
  registrations?: string[];
  bound?: string;
  /** What this address holds, its own account record aside. */
  holder?: string;
  wallet?: string;
  not?: string;
  tokenId?: bigint;
  /**
   * What the search box takes, lowercased: a number (a token id or an ERC-8004 agent id, whole),
   * a 0x prefix (of the UBID, the bound address, the wallet or the holder), or text (in its names).
   */
  q?: string;
  /** Created in [from, to), unix seconds - or, with `byClaim`, first claimed in it. */
  from?: number | null;
  to?: number | null;
  byClaim?: boolean;
  /** Has an ERC-8004 agent id starting with these digits. */
  agentPrefix?: string;
}

/** `stars` and `rating` are most first; their `Asc` least first. An unrated identity is last either way. */
export type IdentityOrder = "newest" | "oldest" | "stars" | "starsAsc" | "tokenId" | "rating" | "ratingAsc";

export interface IdentityRef {
  ubid: Hex;
  /** When it was created, unix seconds: what orders rows across chains. */
  time: number;
  stars: number;
  /** The token id as 64 hex digits, so it sorts as the number it is. */
  token: string;
  /** What a list calls it. */
  name: string;
  /** The average of its live ratings, and how many there are. */
  rating: number | null;
  raters: number;
}

interface Row {
  ubid: Hex;
  created_block: number;
  created_index: number;
  created_time: number | null;
  standard: number;
  registration: Registration;
  claimed: number;
  bound: string;
  token_id: string;
  holder: string | null;
  wallet: string | null;
  stars: number;
  /** Its names, lowercased: what a text search looks in. */
  text: string;
  /** Its ERC-8004 agent ids, each between spaces, so one is found whole: " 12 904 ". */
  agent_ids: string;
  /** The identity as the fold holds it (codec.ts): what a process without the fold reads it from. */
  state: string;
  /** What a list calls it: the order `sort=name` goes by. */
  name: string;
  /** When a counterfactual registration was first applied to it, or null if none was. */
  claimed_time: number | null;
  /** The average of each rater's latest live rating, as a profile shows it, or null with none; and how many raters. */
  rating: number | null;
  raters: number;
}

const COLUMNS = ["ubid", "created_block", "created_index", "created_time", "standard", "registration", "claimed", "bound", "token_id", "holder", "wallet", "stars", "text", "agent_ids", "state", "name", "claimed_time", "rating", "raters"] as const;
const tokenKey = (id: bigint) => id.toString(16).padStart(64, "0");

/** What lists filter and order by. Every one ends newest first, the order within any filter. */
const INDEXES: [string, string][] = [
  // Everything the collections list groups and counts, so it reads this index and never the rows.
  ["rm_identities_collection_counts", "bound, standard, registration, created_block, created_index, created_time, stars"],
  ["rm_identities_newest", "created_block DESC, created_index DESC"],
  ["rm_identities_bound", "bound, created_block DESC, created_index DESC"],
  ["rm_identities_holder", "holder, created_block DESC, created_index DESC"],
  ["rm_identities_wallet", "wallet"],
  ["rm_identities_stars", "stars DESC, created_block DESC, created_index DESC"],
  ["rm_identities_registration", "registration, created_block DESC, created_index DESC"],
  ["rm_identities_claimed", "claimed, created_block DESC, created_index DESC"],
  ["rm_identities_standard", "standard, created_block DESC, created_index DESC"],
  ["rm_identities_bound_token", "bound, token_id, created_block DESC, created_index DESC"],
  ["rm_identities_token", "token_id, created_block DESC, created_index DESC"],
];

/** The statements' own: newest first within each thing a list filters by. */
const STATEMENT_INDEXES: [string, string][] = [
  ["rm_attestations_newest", "block DESC, log_index DESC"],
  ["rm_attestations_attester", "attester, block DESC, log_index DESC"],
  ["rm_attestations_ubid", "ubid, block DESC, log_index DESC"],
  ["rm_attestations_type", "type, block DESC, log_index DESC"],
  ["rm_attestations_standard", "standard, block DESC, log_index DESC"],
];

export interface BoundToken {
  ubid: Hex;
  tokenId: bigint;
  /** Its ERC-8004 agent ids, as written. */
  agentIds: string[];
  /** Its names, lowercased. */
  text: string;
  /** What a list calls it. */
  name: string;
  stars: number;
}

export interface CollectionRef {
  address: Address;
  identities: number;
  registered: number;
  /** The stars its identities have between them. */
  stars: number;
  latest: OrderKey;
  /** The newest identity's block time. */
  time: number | null;
  standard: number;
}

export interface StatementFilter {
  types?: number[];
  /** The standard of the identity the statement is about. */
  standards?: number[];
  attester?: string;
  ubid?: string;
  /** About a UBID that is an identity (resolved) or isn't one yet (unresolved). */
  resolution?: "resolved" | "unresolved";
  /** Made in [from, to), unix seconds - or, with `byFirst`, about a UBID whose first statement was. */
  from?: number | null;
  to?: number | null;
  byFirst?: boolean;
  /** Only the ones that stand: not revoked. */
  live?: boolean;
}

export interface StatementRef {
  attestationId: Hex;
  time: number;
}

interface StatementRow {
  attestation_id: Hex;
  block: number;
  log_index: number;
  time: number | null;
  type: number;
  attester: string;
  ubid: string;
  /** The standard of the identity it is about; null while no identity has that UBID. */
  standard: number | null;
  /** The statement as the fold holds it (codec.ts). */
  record: string;
  revoked: number;
}

const STATEMENT_COLUMNS = ["attestation_id", "block", "log_index", "time", "type", "attester", "ubid", "standard", "record", "revoked"] as const;

/**
 * The tables, asked. Everything a list needs from them is here and reads only: which identities
 * or statements are on a page and how many match, the collections and their counts. The indexing
 * process asks through ReadModel (below), which also writes the rows; a process that only answers
 * requests holds one of these on the same file.
 */
export class Tables {
  constructor(protected readonly db: DatabaseSync) {}

  /** Bring the rows up to the store before reading. Nothing to do for a reader: the writer is another process. */
  flush(): void {}

  /** Whether lists can be ordered from the tables: they are there, of this shape, and every row dated. */
  get usable(): boolean {
    const now = this.changes();
    if (this.checked?.at !== now) {
      let ok = false;
      try {
        const schema = (this.db.prepare("SELECT value FROM rm_meta WHERE key = 'schema'").get() as { value: string } | undefined)?.value;
        const built = this.db.prepare("SELECT 1 FROM rm_meta WHERE key = 'log'").get() !== undefined;
        ok = schema === SCHEMA && built && (this.db.prepare("SELECT (SELECT COUNT(*) FROM rm_identities WHERE created_time IS NULL) + (SELECT COUNT(*) FROM rm_attestations WHERE time IS NULL) AS n").get() as { n: number }).n === 0;
      } catch {
        ok = false; // no tables yet
      }
      this.checked = { at: now, ok };
    }
    return this.checked.ok;
  }

  private checked: { at: number; ok: boolean } | null = null;
  private grouped: { key: string; rows: CollectionRef[] } | null = null;

  /** A number that changes whenever the rows do. A reader's is SQLite's own count of other connections' commits. */
  protected changes(): number {
    return epoch(this.db);
  }

  protected identityTotal(): number {
    return (this.db.prepare("SELECT COUNT(*) AS n FROM rm_identities").get() as { n: number }).n;
  }

  protected statementTotal(): number {
    return (this.db.prepare("SELECT COUNT(*) AS n FROM rm_attestations").get() as { n: number }).n;
  }

  /**
   * The UBIDs of `take` rows that match, in order, after the first `skip`, and how many match in all.
   * `newest`: newest first. `stars`: the most starred first, then newest. `tokenId`: lowest id, then newest.
   * One chain skips in the query; several chains each give their first `offset + limit` to be merged.
   */
  select(filter: IdentityFilter, order: IdentityOrder, take: number, skip = 0): { refs: IdentityRef[]; total: number } {
    this.flush();
    const where: string[] = [];
    const args: (string | number)[] = [];
    const add = (sql: string, ...values: (string | number)[]) => {
      where.push(sql);
      args.push(...values);
    };
    if (filter.standards) add(`standard IN (${filter.standards.map(() => "?").join(",") || "NULL"})`, ...filter.standards);
    if (filter.registrations) {
      const kinds = filter.registrations.filter((r) => r !== "claimed");
      const any = [kinds.length ? `registration IN (${kinds.map(() => "?").join(",")})` : null, filter.registrations.includes("claimed") ? "claimed = 1" : null].filter(Boolean);
      add(any.length ? `(${any.join(" OR ")})` : "0", ...kinds);
    }
    if (filter.bound) add("bound = ?", filter.bound);
    if (filter.holder) add("holder = ? AND bound <> ?", filter.holder, filter.holder);
    if (filter.wallet) add("wallet = ?", filter.wallet);
    if (filter.not) add("ubid <> ?", filter.not);
    if (filter.tokenId !== undefined) add("token_id = ?", tokenKey(filter.tokenId));
    const when = filter.byClaim ? "claimed_time" : "created_time";
    // A bound that isn't a number (from=abc) is one nothing is within, as it always was.
    if (Number.isNaN(filter.from) || Number.isNaN(filter.to)) add("0");
    if (filter.from != null && !Number.isNaN(filter.from)) add(`${when} >= ?`, filter.from);
    if (filter.to != null && !Number.isNaN(filter.to)) add(`${when} < ?`, filter.to);
    if (filter.agentPrefix) add("instr(agent_ids, ?) > 0", ` ${filter.agentPrefix}`);
    if (filter.q) {
      const q = filter.q;
      const numeric = /^#?\d+$/.test(q) ? q.replace(/^#/, "") : null;
      if (numeric !== null) {
        // The number as it is written is the number, or it is nobody's ("007" is not token 7).
        if (BigInt(numeric).toString() === numeric) add("(token_id = ? OR instr(agent_ids, ?) > 0)", tokenKey(BigInt(numeric)), ` ${numeric} `);
        else add("0");
      } else if (/^0x[0-9a-f]{1,64}$/.test(q)) {
        // A prefix, as a range: everything from q up to q followed by a letter past f.
        const end = `${q}g`;
        add("((ubid >= ? AND ubid < ?) OR (bound >= ? AND bound < ?) OR (wallet >= ? AND wallet < ?) OR (holder >= ? AND holder < ?))", q, end, q, end, q, end, q, end);
      } else add("instr(text, ?) > 0", q);
    }
    const cond = where.length ? `WHERE ${where.join(" AND ")}` : "";
    const by = order === "stars" ? "stars DESC, " : order === "starsAsc" ? "stars ASC, " : order === "tokenId" ? "token_id ASC, "
      : order === "rating" ? "rating IS NULL, rating DESC, raters DESC, " : order === "ratingAsc" ? "rating IS NULL, rating ASC, raters ASC, " : "";
    const newest = order === "oldest" ? "created_block ASC, created_index ASC" : "created_block DESC, created_index DESC";
    // Unfiltered, the count is the registry's size: no need to walk the table for it.
    const total = where.length ? (this.db.prepare(`SELECT COUNT(*) AS n FROM rm_identities ${cond}`).get(...args) as { n: number }).n : this.identityTotal();
    const rows = this.db.prepare(`SELECT ubid, created_time, stars, token_id, name, rating, raters FROM rm_identities ${cond} ORDER BY ${by}${newest} LIMIT ? OFFSET ?`).all(...args, take, skip) as { ubid: Hex; created_time: number; stars: number; token_id: string; name: string; rating: number | null; raters: number }[];
    return { refs: rows.map((r) => ({ ubid: r.ubid, time: r.created_time, stars: r.stars, token: r.token_id, name: r.name, rating: r.rating, raters: r.raters })), total };
  }

  /**
   * The contracts identities are bound to, each with what a list of collections says and orders
   * by: how many identities, how many minted, the newest one, and the standard most are bound
   * under (the earliest-seen of them on a tie). `exclude` are the standards that aren't
   * collections; `bound` asks about one contract.
   */
  collections(exclude: number[], bound?: string): CollectionRef[] {
    this.flush();
    // Every collection's line changes only when an identity's row does, so between two events
    // the whole list is the one before.
    const key = `${this.changes()}:${exclude.join(",")}`;
    if (!bound && this.grouped?.key === key) return this.grouped.rows;
    const rows = this.group(exclude, bound);
    if (!bound) this.grouped = { key, rows };
    return rows;
  }

  private group(exclude: number[], bound?: string): CollectionRef[] {
    const not = exclude.length ? `standard NOT IN (${exclude.map(() => "?").join(",")})` : "1";
    const one = bound ? " AND bound = ?" : "";
    const args = bound ? [...exclude, bound] : exclude;
    // (block, index) as one number, so MAX and MIN pick a row's pair together. An index is under a million.
    const key = "created_block * 1000000 + created_index";
    const groups = this.db.prepare(`SELECT bound, COUNT(*) AS n, SUM(registration = 'registered') AS minted, SUM(stars) AS stars, MAX(${key}) AS newest, MAX(created_time) AS time FROM rm_identities WHERE ${not}${one} GROUP BY bound`).all(...args) as { bound: Address; n: number; minted: number; stars: number; newest: number; time: number | null }[];
    const standards = this.db.prepare(`SELECT bound, standard, COUNT(*) AS n, MIN(${key}) AS first FROM rm_identities WHERE ${not}${one} GROUP BY bound, standard`).all(...args) as { bound: Address; standard: number; n: number; first: number }[];
    const most = new Map<Address, { standard: number; n: number; first: number }>();
    for (const s of standards) {
      const best = most.get(s.bound);
      if (!best || s.n > best.n || (s.n === best.n && s.first < best.first)) most.set(s.bound, s);
    }
    return groups.map((g) => ({
      address: g.bound, identities: g.n, registered: g.minted, stars: g.stars, time: g.time,
      latest: { blockNumber: BigInt(Math.floor(g.newest / 1_000_000)), logIndex: g.newest % 1_000_000 },
      standard: most.get(g.bound)!.standard,
    }));
  }

  /** A collection's identities, newest first: `take` UBIDs after the first `skip`. */
  newestOf(bound: string, exclude: number[], take: number, skip: number): Hex[] {
    const not = exclude.length ? ` AND standard NOT IN (${exclude.map(() => "?").join(",")})` : "";
    return (this.db.prepare(`SELECT ubid FROM rm_identities WHERE bound = ?${not} ORDER BY created_block DESC, created_index DESC LIMIT ? OFFSET ?`).all(bound, ...exclude, take, skip) as { ubid: Hex }[]).map((r) => r.ubid);
  }

  /**
   * A collection's newest identities that have a card read, newest first: where its pictures are
   * looked for. One walk down the index, a card's presence asked by its key - so a collection
   * whose newest thousands haven't been read yet (a big mint, the day after) costs milliseconds,
   * not a lookup of every one of them. The cards are the worker's rows in the same file; where
   * there are none to ask (a file without them), the newest identities as they are.
   */
  newestWithCard(bound: string, exclude: number[], take: number): Hex[] {
    const not = exclude.length ? ` AND i.standard NOT IN (${exclude.map(() => "?").join(",")})` : "";
    try {
      return (this.db.prepare(
        `SELECT i.ubid FROM rm_identities i WHERE i.bound = ?${not} AND EXISTS (SELECT 1 FROM advisory_cards c WHERE c.ubid = i.ubid AND c.card IS NOT NULL)
         ORDER BY i.created_block DESC, i.created_index DESC LIMIT ?`,
      ).all(bound, ...exclude, take) as { ubid: Hex }[]).map((r) => r.ubid);
    } catch {
      return this.newestOf(bound, exclude, take, 0);
    }
  }

  /**
   * The first `take` addresses starting with a 0x prefix that an identity is bound to, held by,
   * or names as its wallet - in the order identities came to be, and within one, in that order.
   */
  addressesStarting(prefix: string, take: number): Address[] {
    this.flush();
    const end = `${prefix}g`;
    const key = "created_block * 1000000 + created_index";
    return (this.db.prepare(
      `SELECT a FROM (
         SELECT bound AS a, ${key} AS k, 0 AS r FROM rm_identities WHERE bound >= ? AND bound < ?
         UNION ALL SELECT holder, ${key}, 1 FROM rm_identities WHERE holder >= ? AND holder < ?
         UNION ALL SELECT wallet, ${key}, 2 FROM rm_identities WHERE wallet >= ? AND wallet < ?
       ) GROUP BY a ORDER BY MIN(k * 10 + r) LIMIT ?`,
    ).all(prefix, end, prefix, end, prefix, end, take) as { a: Address }[]).map((r) => r.a);
  }

  /**
   * What a collection's list of tokens needs to know of each agent bound to one: which token, what
   * it is called and searched by, its agent ids and its stars. Columns, not the agents' records:
   * a list asks this of every agent in the collection to show sixty tokens. By token id, and
   * kept until the rows change: paging, sorting and searching one collection ask it again and
   * again, and between two writes the answer is the one before. Shared - nobody may change it.
   */
  boundTokens(bound: string, standard: number): ReadonlyMap<bigint, BoundToken> {
    this.flush();
    const now = this.changes();
    if (this.boundAt !== now || this.boundKept.size >= Tables.BOUND_KEPT) {
      this.boundKept.clear();
      this.boundAt = now;
    }
    const key = `${bound}:${standard}`;
    let kept = this.boundKept.get(key);
    if (!kept) {
      kept = new Map();
      for (const r of this.db.prepare("SELECT ubid, token_id, agent_ids, text, name, stars FROM rm_identities WHERE bound = ? AND standard = ?").all(bound, standard) as { ubid: Hex; token_id: string; agent_ids: string; text: string; name: string; stars: number }[]) {
        const tokenId = BigInt(`0x${r.token_id}`);
        kept.set(tokenId, { ubid: r.ubid, tokenId, agentIds: r.agent_ids.trim() ? r.agent_ids.trim().split(" ") : [], text: r.text, name: r.name, stars: r.stars });
      }
      this.boundKept.set(key, kept);
    }
    return kept;
  }

  /** The collections whose bound tokens are kept at once: the few being browsed between two writes. */
  private static readonly BOUND_KEPT = 16;
  private readonly boundKept = new Map<string, Map<bigint, BoundToken>>();
  private boundAt = -1;

  /** Every identity's UBID, oldest first. */
  ubids(): Hex[] {
    this.flush();
    return (this.db.prepare("SELECT ubid FROM rm_identities ORDER BY created_block, created_index").all() as { ubid: Hex }[]).map((r) => r.ubid);
  }

  /** How many identities match, without their rows. */
  count(filter: IdentityFilter): number {
    return this.select(filter, "newest", 0).total;
  }

  /** The ids of `take` statements that match, newest first (or `oldest` first), after the first `skip`, and how many match in all. */
  statements(filter: StatementFilter, take: number, skip = 0, oldest = false): { refs: StatementRef[]; total: number } {
    this.flush();
    const where: string[] = [];
    const args: (string | number)[] = [];
    const add = (sql: string, ...values: (string | number)[]) => {
      where.push(sql);
      args.push(...values);
    };
    if (filter.types) add(`type IN (${filter.types.map(() => "?").join(",") || "NULL"})`, ...filter.types);
    if (filter.standards) add(`standard IN (${filter.standards.map(() => "?").join(",") || "NULL"})`, ...filter.standards);
    if (filter.attester) add("attester = ?", filter.attester);
    if (filter.ubid) add("ubid = ?", filter.ubid);
    if (filter.resolution === "resolved") add("standard IS NOT NULL");
    if (filter.resolution === "unresolved") add("standard IS NULL");
    if (filter.live) add("revoked = 0");
    const when = filter.byFirst ? "(SELECT MIN(x.time) FROM rm_attestations x WHERE x.ubid = rm_attestations.ubid)" : "time";
    if (Number.isNaN(filter.from) || Number.isNaN(filter.to)) add("0");
    if (filter.from != null && !Number.isNaN(filter.from)) add(`${when} >= ?`, filter.from);
    if (filter.to != null && !Number.isNaN(filter.to)) add(`${when} < ?`, filter.to);
    const cond = where.length ? `WHERE ${where.join(" AND ")}` : "";
    const total = where.length ? (this.db.prepare(`SELECT COUNT(*) AS n FROM rm_attestations ${cond}`).get(...args) as { n: number }).n : this.statementTotal();
    const rows = take > 0 ? this.db.prepare(`SELECT attestation_id, time FROM rm_attestations ${cond} ORDER BY ${oldest ? "block ASC, log_index ASC" : "block DESC, log_index DESC"} LIMIT ? OFFSET ?`).all(...args, take, skip) as { attestation_id: Hex; time: number }[] : [];
    return { refs: rows.map((r) => ({ attestationId: r.attestation_id, time: r.time })), total };
  }
}

export class ReadModel extends Tables {
  /** Rows whose block time isn't known. While there are any, lists across chains can't be ordered from the table. */
  private undated = 0;
  private cursor = "";
  private generation = -1;
  /** Whether `ready` has run. Until it has there may be no tables, and it writes every row when it does. */
  private built = false;

  constructor(
    db: DatabaseSync,
    private readonly store: ProjectionStore,
    private readonly holderOf: (id: IdentityState) => Address | null,
    private readonly timeOf: (order: OrderKey) => number | null,
    /** What an identity is called: its names for a search, and the one a list shows (ViewReader). */
    private readonly names: { searchText(id: IdentityState): string; listName(id: IdentityState): string },
    /** What says which log this is: its event count and checkpoint. */
    private readonly logStamp: () => string,
    private readonly log: (line: string) => void = () => {},
  ) {
    super(db);
  }

  /** Whether the tables in the file are of this shape. Not there at all is "no". */
  private current(): boolean {
    try {
      return (this.db.prepare("SELECT value FROM rm_meta WHERE key = 'schema'").get() as { value: string } | undefined)?.value === SCHEMA;
    } catch {
      return false;
    }
  }

  /** Make the tables anew, of this shape. Inside the caller's transaction, so nobody reading the file sees them half made. */
  private create(): void {
    this.db.exec("DROP TABLE IF EXISTS rm_identities; DROP TABLE IF EXISTS rm_attestations; DROP TABLE IF EXISTS rm_history; DROP TABLE IF EXISTS rm_wallets; DROP TABLE IF EXISTS rm_agents; DROP TABLE IF EXISTS rm_meta;");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS rm_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS rm_identities (
        ubid TEXT PRIMARY KEY, created_block INTEGER NOT NULL, created_index INTEGER NOT NULL, created_time INTEGER,
        standard INTEGER NOT NULL, registration TEXT NOT NULL, claimed INTEGER NOT NULL, bound TEXT NOT NULL, token_id TEXT NOT NULL,
        holder TEXT, wallet TEXT, stars INTEGER NOT NULL, text TEXT NOT NULL, agent_ids TEXT NOT NULL, state TEXT NOT NULL, name TEXT NOT NULL, claimed_time INTEGER,
        rating REAL, raters INTEGER NOT NULL DEFAULT 0
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS rm_attestations (
        attestation_id TEXT PRIMARY KEY, block INTEGER NOT NULL, log_index INTEGER NOT NULL, time INTEGER,
        type INTEGER NOT NULL, attester TEXT NOT NULL, ubid TEXT NOT NULL, standard INTEGER, record TEXT NOT NULL, revoked INTEGER NOT NULL
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS rm_history (ubid TEXT NOT NULL, seq INTEGER NOT NULL, entry TEXT NOT NULL, PRIMARY KEY (ubid, seq)) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS rm_wallets (address TEXT PRIMARY KEY, designation TEXT NOT NULL) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS rm_agents (agent_id TEXT PRIMARY KEY, state TEXT NOT NULL) WITHOUT ROWID;
    `);
    this.db.prepare("INSERT OR REPLACE INTO rm_meta (key, value) VALUES ('schema', ?)").run(SCHEMA);
  }

  /**
   * The rating columns, on a table made before there were any: added where it stands and filled
   * for the identities that have a rating, in one transaction. Not a new schema - that drops the
   * tables, and a process answering from this file can't use them until it is restarted too; a
   * column it never reads does it no harm.
   */
  private addRatings(): void {
    const columns = this.db.prepare("PRAGMA table_info(rm_identities)").all() as { name: string }[];
    if (columns.some((c) => c.name === "rating")) return;
    this.db.exec("BEGIN");
    try {
      this.db.exec("ALTER TABLE rm_identities ADD COLUMN rating REAL; ALTER TABLE rm_identities ADD COLUMN raters INTEGER NOT NULL DEFAULT 0;");
      const set = this.db.prepare("UPDATE rm_identities SET rating = ?, raters = ? WHERE ubid = ?");
      for (const ubid of this.rated()) {
        const r = this.store.reputation(ubid);
        set.run(r.ratingAverage, r.ratings.length, ubid);
      }
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
    this.version++;
  }

  /** The UBIDs anyone has rated: the only ones whose rating is worth working out when every row is written. */
  private rated(): Set<Hex> {
    const rated = new Set<Hex>();
    for (const a of this.store.attestations.values()) if (a.attestationType === AttestationType.RATING) rated.add(a.ubid);
    return rated;
  }

  private index(): void {
    this.db.exec("DROP INDEX IF EXISTS rm_identities_collections"); // the same without the stars, from before a collection's were added up
    for (const [name, columns] of INDEXES) this.db.exec(`CREATE INDEX IF NOT EXISTS ${name} ON rm_identities (${columns})`);
    for (const [name, columns] of STATEMENT_INDEXES) this.db.exec(`CREATE INDEX IF NOT EXISTS ${name} ON rm_attestations (${columns})`);
  }

  /**
   * After the log has been folded: the table is the store's, or is made so. When the stamp is the
   * log's the table was kept up to the last event and is trusted as it is; otherwise it is built
   * again from the store. Either way nothing is left waiting.
   */
  ready(rebuild = false): void {
    this.built = true;
    this.generation = this.store.generation;
    const stamp = this.logStamp();
    const current = this.current();
    if (current) this.addRatings();
    const kept = () => {
      const stored = (this.db.prepare("SELECT value FROM rm_meta WHERE key = 'log'").get() as { value: string } | undefined)?.value;
      const rows = (this.db.prepare("SELECT COUNT(*) AS n FROM rm_identities").get() as { n: number }).n;
      const statements = (this.db.prepare("SELECT COUNT(*) AS n FROM rm_attestations").get() as { n: number }).n;
      return stored === stamp && rows === this.store.identities.size && statements === this.store.attestations.size;
    };
    if (!rebuild && current && kept()) {
      this.store.drainTouched();
    } else {
      const started = Date.now();
      // One transaction, the tables' own making included: a process reading this file (reader.ts)
      // sees the rows as they were until these are all there, never an empty table in between.
      this.db.exec("BEGIN");
      try {
        if (!current) this.create();
        // Rows first and the indexes after: filling a table through its indexes is several times the work.
        for (const [name] of [...INDEXES, ...STATEMENT_INDEXES]) this.db.exec(`DROP INDEX IF EXISTS ${name}`);
        this.db.exec("DELETE FROM rm_identities; DELETE FROM rm_attestations; DELETE FROM rm_history; DELETE FROM rm_wallets; DELETE FROM rm_agents;");
        this.putRest(this.store.history.keys(), this.store.walletUbid.keys(), this.store.agents.keys(), true);
        this.store.drainTouchedWallets();
        this.version++;
        this.putStatements([...this.store.attestations.values()]);
        // Every identity's stars in one pass over the statements, not one reputation each.
        this.put([...this.store.identities.values()], this.store.starCounts());
        this.index();
        this.stamp(stamp);
        this.db.exec("COMMIT");
      } catch (e) {
        this.db.exec("ROLLBACK");
        throw e;
      }
      this.store.drainTouched();
      if (this.store.identities.size) this.log(`Read model: ${this.store.identities.size} identities and ${this.store.attestations.size} statements written in ${((Date.now() - started) / 1000).toFixed(1)}s`);
    }
    this.countUndated();
  }

  /** Whether lists can be ordered from the tables: built, and every row dated. */
  override get usable(): boolean {
    return this.undated === 0;
  }

  protected override changes(): number {
    return this.version;
  }

  protected override identityTotal(): number {
    return this.store.identities.size;
  }

  protected override statementTotal(): number {
    return this.store.attestations.size;
  }

  /** Write the rows of whatever events have touched since the last call. Before any query reads. */
  override flush(): void {
    if (!this.built) return this.ready();
    // The store was emptied and folded again (a reorg): the table is the old store's.
    if (this.generation !== this.store.generation) return this.ready(true);
    const touched = this.store.drainTouched();
    const wallets = this.store.drainTouchedWallets();
    if (touched.size === 0 && wallets.size === 0) return;
    const ids: IdentityState[] = [];
    const gone: Hex[] = [];
    for (const ubid of touched) {
      const id = this.store.identities.get(ubid);
      if (id) ids.push(id);
      else gone.push(ubid);
    }
    this.db.exec("BEGIN");
    try {
      this.put(ids);
      const drop = this.db.prepare("DELETE FROM rm_identities WHERE ubid = ?");
      for (const ubid of gone) drop.run(ubid);
      if (gone.length) this.version++;
      // The statements about each touched UBID: a new one, one revoked and made again, or - when
      // the identity itself has just come to be - every one made about it before it did.
      for (const ubid of touched) this.putStatements(this.store.attestationsAbout(ubid));
      // And the rest of what the fold holds about them: their trail, their agents, who points at whom.
      this.putRest(touched, wallets, ids.flatMap((id) => id.agentIds));
      this.stamp(this.logStamp());
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
    this.countUndated();
  }

  /** The holders the worker just read, written in the advisory store's own transaction. */
  holdersWritten(holders: Map<Hex, HolderFact>): void {
    if (!this.built) return;
    const set = this.db.prepare("UPDATE rm_identities SET holder = ? WHERE ubid = ?");
    for (const ubid of holders.keys()) {
      const id = this.store.identities.get(ubid);
      if (id) set.run(this.holderOf(id), ubid);
    }
  }

  /** Cards were read, or contracts changed what they are called: the names in those identities' rows follow. */
  namesWritten(cards: Iterable<Hex>, contracts: Address[]): void {
    if (!this.built) return;
    const ids: IdentityState[] = [];
    for (const ubid of cards) {
      const id = this.store.identities.get(ubid);
      if (id) ids.push(id);
    }
    for (const address of contracts) {
      for (const { ubid } of this.db.prepare("SELECT ubid FROM rm_identities WHERE bound = ?").all(address) as { ubid: Hex }[]) {
        const id = this.store.identities.get(ubid);
        if (id) ids.push(id);
      }
    }
    const set = this.db.prepare("UPDATE rm_identities SET text = ?, name = ? WHERE ubid = ?");
    for (const id of ids) set.run(this.names.searchText(id), this.names.listName(id), id.ubid);
  }

  /**
   * Check the next `n` rows against the store, in UBID order and round again, rewriting any that
   * differ. Returns how many did. None should: one that does is a change nothing reported.
   */
  reconcile(n: number): number {
    this.flush();
    const rows = this.db.prepare(`SELECT ${COLUMNS.join(", ")} FROM rm_identities WHERE ubid > ? ORDER BY ubid LIMIT ?`).all(this.cursor, n) as unknown as Row[];
    this.cursor = rows.length < n ? "" : rows.at(-1)!.ubid;
    const wrong: IdentityState[] = [];
    const gone: Hex[] = [];
    for (const row of rows) {
      const id = this.store.identities.get(row.ubid);
      if (!id) gone.push(row.ubid);
      else if (COLUMNS.some((c) => (row[c] ?? null) !== (this.rowOf(id)[c] ?? null))) wrong.push(id);
    }
    // A row short of the store is one never written.
    const missing = rows.length < n && this.cursor === "" && (this.db.prepare("SELECT COUNT(*) AS n FROM rm_identities").get() as { n: number }).n - gone.length < this.store.identities.size;
    if (missing) {
      const have = new Set((this.db.prepare("SELECT ubid FROM rm_identities").all() as { ubid: Hex }[]).map((r) => r.ubid));
      for (const id of this.store.identities.values()) if (!have.has(id.ubid)) wrong.push(id);
    }
    if (wrong.length + gone.length === 0) return 0;
    this.db.exec("BEGIN");
    try {
      this.put(wrong);
      const drop = this.db.prepare("DELETE FROM rm_identities WHERE ubid = ?");
      for (const ubid of gone) drop.run(ubid);
      this.version++;
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
    this.countUndated();
    this.log(`Read model: ${wrong.length + gone.length} identity rows differed from the store and were rewritten (first: ${wrong[0]?.ubid ?? gone[0]})`);
    return wrong.length + gone.length;
  }

  /** Goes up whenever identity rows are written: what a kept answer was counted from. */
  private version = 0;

  private statementCursor = "";
  /** As `reconcile`, for the statements. */
  reconcileStatements(n: number): number {
    this.flush();
    const rows = this.db.prepare(`SELECT ${STATEMENT_COLUMNS.join(", ")} FROM rm_attestations WHERE attestation_id > ? ORDER BY attestation_id LIMIT ?`).all(this.statementCursor, n) as unknown as StatementRow[];
    const end = rows.length < n;
    this.statementCursor = end ? "" : rows.at(-1)!.attestation_id;
    const wrong: AttestationRecord[] = [];
    const gone: Hex[] = [];
    for (const row of rows) {
      const a = this.store.attestations.get(row.attestation_id);
      if (!a) gone.push(row.attestation_id);
      else if (STATEMENT_COLUMNS.some((c) => (row[c] ?? null) !== (this.statementRow(a)[c] ?? null))) wrong.push(a);
    }
    if (end && (this.db.prepare("SELECT COUNT(*) AS n FROM rm_attestations").get() as { n: number }).n - gone.length < this.store.attestations.size) {
      const have = new Set((this.db.prepare("SELECT attestation_id FROM rm_attestations").all() as { attestation_id: Hex }[]).map((r) => r.attestation_id));
      for (const a of this.store.attestations.values()) if (!have.has(a.attestationId)) wrong.push(a);
    }
    if (wrong.length + gone.length === 0) return 0;
    this.db.exec("BEGIN");
    try {
      this.putStatements(wrong);
      const drop = this.db.prepare("DELETE FROM rm_attestations WHERE attestation_id = ?");
      for (const id of gone) drop.run(id);
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
    this.countUndated();
    this.log(`Read model: ${wrong.length + gone.length} statement rows differed from the store and were rewritten (first: ${wrong[0]?.attestationId ?? gone[0]})`);
    return wrong.length + gone.length;
  }

  private statementRow(a: AttestationRecord): StatementRow {
    return {
      attestation_id: a.attestationId,
      block: Number(a.order.blockNumber),
      log_index: a.order.logIndex,
      time: this.timeOf(a.order),
      type: a.attestationType,
      attester: a.attester,
      ubid: a.ubid,
      standard: this.store.identities.get(a.ubid)?.standard ?? null,
      record: encode(a),
      revoked: a.revoked ? 1 : 0,
    };
  }

  private putStatements(list: readonly AttestationRecord[]): void {
    if (list.length === 0) return;
    const insert = this.db.prepare(`INSERT OR REPLACE INTO rm_attestations (${STATEMENT_COLUMNS.join(", ")}) VALUES (${STATEMENT_COLUMNS.map(() => "?").join(", ")})`);
    for (const a of list) {
      const row = this.statementRow(a);
      insert.run(...STATEMENT_COLUMNS.map((c) => row[c]));
    }
  }

  private rowOf(id: IdentityState, stars?: Map<Hex, number>, rated?: Set<Hex>): Row {
    // Every row at once is given the star counts and who is rated, so only those are worked out one by one.
    const reputation = stars && rated && !rated.has(id.ubid) ? null : this.store.reputation(id.ubid);
    return {
      ubid: id.ubid,
      created_block: Number(id.created.blockNumber),
      created_index: id.created.logIndex,
      created_time: this.timeOf(id.created),
      standard: id.standard,
      registration: registrationOf(id),
      claimed: id.claimed ? 1 : 0,
      bound: id.boundAddress,
      token_id: tokenKey(id.tokenId),
      holder: this.holderOf(id),
      wallet: id.agentWallet,
      text: this.names.searchText(id),
      agent_ids: id.agentIds.length ? ` ${id.agentIds.join(" ")} ` : "",
      state: encode(id),
      name: this.names.listName(id),
      claimed_time: this.claimedAt(id),
      stars: stars ? stars.get(id.ubid) ?? 0 : reputation!.stars,
      rating: reputation?.ratingAverage ?? null,
      raters: reputation?.ratings.length ?? 0,
    };
  }

  /** When the first counterfactual registration was applied to an identity: what "claimed in this window" goes by. */
  private claimedAt(id: IdentityState): number | null {
    const first = this.store.history.get(id.ubid)?.find((h) => h.eventName === "CounterfactualAgentRegistered" && h.outcome === "applied")?.order;
    return first ? this.timeOf(first) : null;
  }

  private put(ids: IdentityState[], stars?: Map<Hex, number>): void {
    if (ids.length === 0) return;
    this.version++;
    const insert = this.db.prepare(`INSERT OR REPLACE INTO rm_identities (${COLUMNS.join(", ")}) VALUES (${COLUMNS.map(() => "?").join(", ")})`);
    const rated = stars ? this.rated() : undefined;
    for (const id of ids) {
      const row = this.rowOf(id, stars, rated);
      insert.run(...COLUMNS.map((c) => row[c]));
    }
  }

  private stamp(value: string): void {
    const put = this.db.prepare("INSERT OR REPLACE INTO rm_meta (key, value) VALUES (?, ?)");
    put.run("log", value);
    // The figures an overview gives that are nobody's row.
    put.run("counts", JSON.stringify({ agents: this.store.agents.size, dropped: this.store.dropped.length, inertRevocations: this.store.inertRevocations.length }));
  }

  /**
   * What isn't a list's row but a process without the fold still reads: each UBID's history (only
   * ever added to, so only what is past the rows already there is written), each address's wallet
   * designation, each agent.
   */
  private putRest(ubids: Iterable<Hex>, wallets: Iterable<Address>, agents: Iterable<bigint>, empty = false): void {
    const have = this.db.prepare("SELECT COUNT(*) AS n FROM rm_history WHERE ubid = ?");
    const entry = this.db.prepare("INSERT OR REPLACE INTO rm_history (ubid, seq, entry) VALUES (?, ?, ?)");
    for (const ubid of ubids) {
      const trail = this.store.history.get(ubid) ?? [];
      // `empty`: the tables were just emptied, so there is nothing to count.
      for (let seq = empty ? 0 : (have.get(ubid) as { n: number }).n; seq < trail.length; seq++) entry.run(ubid, seq, encode(trail[seq]));
    }
    const point = this.db.prepare("INSERT OR REPLACE INTO rm_wallets (address, designation) VALUES (?, ?)");
    const unpoint = this.db.prepare("DELETE FROM rm_wallets WHERE address = ?");
    for (const address of wallets) {
      const d = this.store.walletUbid.get(address);
      if (d) point.run(address, encode(d));
      else unpoint.run(address);
    }
    const agent = this.db.prepare("INSERT OR REPLACE INTO rm_agents (agent_id, state) VALUES (?, ?)");
    for (const id of agents) {
      const a = this.store.agents.get(id);
      if (a) agent.run(id.toString(), encode(a));
    }
  }

  private countUndated(): void {
    this.undated = (this.db.prepare("SELECT (SELECT COUNT(*) FROM rm_identities WHERE created_time IS NULL) + (SELECT COUNT(*) FROM rm_attestations WHERE time IS NULL) AS n").get() as { n: number }).n;
  }
}

/** Wire the advisory store's writes to the table: holders, and the names cards and contracts give. */
export function followHolders(advisories: AdvisoryStore, model: ReadModel): void {
  advisories.onHolders = (holders) => model.holdersWritten(holders);
  advisories.onNames = (cards, contracts) => model.namesWritten(cards, contracts);
}
