import type { DatabaseSync } from "node:sqlite";
import type { Address, Hex } from "viem";
import type { AdvisoryStore, HolderFact } from "./advisories.js";
import type { AttestationRecord, IdentityState, OrderKey, ProjectionStore } from "./projection.js";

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
const SCHEMA = "2";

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
}

export type IdentityOrder = "newest" | "stars" | "tokenId";

export interface IdentityRef {
  ubid: Hex;
  /** When it was created, unix seconds: what orders rows across chains. */
  time: number;
  stars: number;
  /** The token id as 64 hex digits, so it sorts as the number it is. */
  token: string;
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
}

const COLUMNS = ["ubid", "created_block", "created_index", "created_time", "standard", "registration", "claimed", "bound", "token_id", "holder", "wallet", "stars"] as const;
const tokenKey = (id: bigint) => id.toString(16).padStart(64, "0");

/** What lists filter and order by. Every one ends newest first, the order within any filter. */
const INDEXES: [string, string][] = [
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

export interface CollectionRef {
  address: Address;
  identities: number;
  registered: number;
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
}

const STATEMENT_COLUMNS = ["attestation_id", "block", "log_index", "time", "type", "attester", "ubid", "standard"] as const;

export class ReadModel {
  /** Rows whose block time isn't known. While there are any, lists across chains can't be ordered from the table. */
  private undated = 0;
  private cursor = "";
  private generation = -1;

  constructor(
    private readonly db: DatabaseSync,
    private readonly store: ProjectionStore,
    private readonly holderOf: (id: IdentityState) => Address | null,
    private readonly timeOf: (order: OrderKey) => number | null,
    /** What says which log this is: its event count and checkpoint. */
    private readonly logStamp: () => string,
    private readonly log: (line: string) => void = () => {},
  ) {
    const version = (() => {
      try {
        return (db.prepare("SELECT value FROM rm_meta WHERE key = 'schema'").get() as { value: string } | undefined)?.value;
      } catch {
        return undefined;
      }
    })();
    if (version !== undefined && version !== SCHEMA) db.exec("DROP TABLE IF EXISTS rm_identities; DROP TABLE IF EXISTS rm_attestations; DROP TABLE IF EXISTS rm_meta;");
    db.exec(`
      CREATE TABLE IF NOT EXISTS rm_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS rm_identities (
        ubid TEXT PRIMARY KEY, created_block INTEGER NOT NULL, created_index INTEGER NOT NULL, created_time INTEGER,
        standard INTEGER NOT NULL, registration TEXT NOT NULL, claimed INTEGER NOT NULL, bound TEXT NOT NULL, token_id TEXT NOT NULL,
        holder TEXT, wallet TEXT, stars INTEGER NOT NULL
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS rm_attestations (
        attestation_id TEXT PRIMARY KEY, block INTEGER NOT NULL, log_index INTEGER NOT NULL, time INTEGER,
        type INTEGER NOT NULL, attester TEXT NOT NULL, ubid TEXT NOT NULL, standard INTEGER
      ) WITHOUT ROWID;
    `);
    db.prepare("INSERT OR REPLACE INTO rm_meta (key, value) VALUES ('schema', ?)").run(SCHEMA);
    this.index();
  }

  private index(): void {
    for (const [name, columns] of INDEXES) this.db.exec(`CREATE INDEX IF NOT EXISTS ${name} ON rm_identities (${columns})`);
    for (const [name, columns] of STATEMENT_INDEXES) this.db.exec(`CREATE INDEX IF NOT EXISTS ${name} ON rm_attestations (${columns})`);
  }

  /**
   * After the log has been folded: the table is the store's, or is made so. When the stamp is the
   * log's the table was kept up to the last event and is trusted as it is; otherwise it is built
   * again from the store. Either way nothing is left waiting.
   */
  ready(rebuild = false): void {
    this.generation = this.store.generation;
    const stamp = this.logStamp();
    const stored = (this.db.prepare("SELECT value FROM rm_meta WHERE key = 'log'").get() as { value: string } | undefined)?.value;
    const rows = (this.db.prepare("SELECT COUNT(*) AS n FROM rm_identities").get() as { n: number }).n;
    const statements = (this.db.prepare("SELECT COUNT(*) AS n FROM rm_attestations").get() as { n: number }).n;
    if (!rebuild && stored === stamp && rows === this.store.identities.size && statements === this.store.attestations.size) {
      this.store.drainTouched();
    } else {
      const started = Date.now();
      this.db.exec("BEGIN");
      try {
        // Rows first and the indexes after: filling a table through its indexes is several times the work.
        for (const [name] of [...INDEXES, ...STATEMENT_INDEXES]) this.db.exec(`DROP INDEX IF EXISTS ${name}`);
        this.db.exec("DELETE FROM rm_identities; DELETE FROM rm_attestations;");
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

  /** Whether lists can be ordered from the table: built, and every row dated. */
  get usable(): boolean {
    return this.undated === 0;
  }

  /** Write the rows of whatever events have touched since the last call. Before any query reads. */
  flush(): void {
    // The store was emptied and folded again (a reorg): the table is the old store's.
    if (this.generation !== this.store.generation) return this.ready(true);
    const touched = this.store.drainTouched();
    if (touched.size === 0) return;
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
      // The statements about each touched UBID: a new one, one revoked and made again, or - when
      // the identity itself has just come to be - every one made about it before it did.
      for (const ubid of touched) this.putStatements(this.store.attestationsAbout(ubid));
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
    const set = this.db.prepare("UPDATE rm_identities SET holder = ? WHERE ubid = ?");
    for (const ubid of holders.keys()) {
      const id = this.store.identities.get(ubid);
      if (id) set.run(this.holderOf(id), ubid);
    }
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
    const cond = where.length ? `WHERE ${where.join(" AND ")}` : "";
    const by = order === "stars" ? "stars DESC, " : order === "tokenId" ? "token_id ASC, " : "";
    // Unfiltered, the count is the registry's size: no need to walk the table for it.
    const total = where.length ? (this.db.prepare(`SELECT COUNT(*) AS n FROM rm_identities ${cond}`).get(...args) as { n: number }).n : this.store.identities.size;
    const rows = this.db.prepare(`SELECT ubid, created_time, stars, token_id FROM rm_identities ${cond} ORDER BY ${by}created_block DESC, created_index DESC LIMIT ? OFFSET ?`).all(...args, take, skip) as { ubid: Hex; created_time: number; stars: number; token_id: string }[];
    return { refs: rows.map((r) => ({ ubid: r.ubid, time: r.created_time, stars: r.stars, token: r.token_id })), total };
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
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
    this.countUndated();
    this.log(`Read model: ${wrong.length + gone.length} identity rows differed from the store and were rewritten (first: ${wrong[0]?.ubid ?? gone[0]})`);
    return wrong.length + gone.length;
  }

  /**
   * The contracts identities are bound to, each with what a list of collections says and orders
   * by: how many identities, how many minted, the newest one, and the standard most are bound
   * under (the earliest-seen of them on a tie). `exclude` are the standards that aren't
   * collections; `bound` asks about one contract.
   */
  collections(exclude: number[], bound?: string): CollectionRef[] {
    this.flush();
    const not = exclude.length ? `standard NOT IN (${exclude.map(() => "?").join(",")})` : "1";
    const one = bound ? " AND bound = ?" : "";
    const args = bound ? [...exclude, bound] : exclude;
    // (block, index) as one number, so MAX and MIN pick a row's pair together. An index is under a million.
    const key = "created_block * 1000000 + created_index";
    const groups = this.db.prepare(`SELECT bound, COUNT(*) AS n, SUM(registration = 'registered') AS minted, MAX(${key}) AS newest, MAX(created_time) AS time FROM rm_identities WHERE ${not}${one} GROUP BY bound`).all(...args) as { bound: Address; n: number; minted: number; newest: number; time: number | null }[];
    const standards = this.db.prepare(`SELECT bound, standard, COUNT(*) AS n, MIN(${key}) AS first FROM rm_identities WHERE ${not}${one} GROUP BY bound, standard`).all(...args) as { bound: Address; standard: number; n: number; first: number }[];
    const most = new Map<Address, { standard: number; n: number; first: number }>();
    for (const s of standards) {
      const best = most.get(s.bound);
      if (!best || s.n > best.n || (s.n === best.n && s.first < best.first)) most.set(s.bound, s);
    }
    return groups.map((g) => ({
      address: g.bound, identities: g.n, registered: g.minted, time: g.time,
      latest: { blockNumber: BigInt(Math.floor(g.newest / 1_000_000)), logIndex: g.newest % 1_000_000 },
      standard: most.get(g.bound)!.standard,
    }));
  }

  /** A collection's identities, newest first: `take` UBIDs after the first `skip`. */
  newestOf(bound: string, exclude: number[], take: number, skip: number): Hex[] {
    const not = exclude.length ? ` AND standard NOT IN (${exclude.map(() => "?").join(",")})` : "";
    return (this.db.prepare(`SELECT ubid FROM rm_identities WHERE bound = ?${not} ORDER BY created_block DESC, created_index DESC LIMIT ? OFFSET ?`).all(bound, ...exclude, take, skip) as { ubid: Hex }[]).map((r) => r.ubid);
  }

  /** How many identities match, without their rows. */
  count(filter: IdentityFilter): number {
    return this.select(filter, "newest", 0).total;
  }

  /** The ids of `take` statements that match, newest first, after the first `skip`, and how many match in all. */
  statements(filter: StatementFilter, take: number, skip = 0): { refs: StatementRef[]; total: number } {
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
    const cond = where.length ? `WHERE ${where.join(" AND ")}` : "";
    const total = where.length ? (this.db.prepare(`SELECT COUNT(*) AS n FROM rm_attestations ${cond}`).get(...args) as { n: number }).n : this.store.attestations.size;
    const rows = take > 0 ? this.db.prepare(`SELECT attestation_id, time FROM rm_attestations ${cond} ORDER BY block DESC, log_index DESC LIMIT ? OFFSET ?`).all(...args, take, skip) as { attestation_id: Hex; time: number }[] : [];
    return { refs: rows.map((r) => ({ attestationId: r.attestation_id, time: r.time })), total };
  }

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

  private rowOf(id: IdentityState, stars?: Map<Hex, number>): Row {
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
      stars: stars ? stars.get(id.ubid) ?? 0 : this.store.reputation(id.ubid).stars,
    };
  }

  private put(ids: IdentityState[], stars?: Map<Hex, number>): void {
    if (ids.length === 0) return;
    const insert = this.db.prepare(`INSERT OR REPLACE INTO rm_identities (${COLUMNS.join(", ")}) VALUES (${COLUMNS.map(() => "?").join(", ")})`);
    for (const id of ids) {
      const row = this.rowOf(id, stars);
      insert.run(...COLUMNS.map((c) => row[c]));
    }
  }

  private stamp(value: string): void {
    this.db.prepare("INSERT OR REPLACE INTO rm_meta (key, value) VALUES ('log', ?)").run(value);
  }

  private countUndated(): void {
    this.undated = (this.db.prepare("SELECT (SELECT COUNT(*) FROM rm_identities WHERE created_time IS NULL) + (SELECT COUNT(*) FROM rm_attestations WHERE time IS NULL) AS n").get() as { n: number }).n;
  }
}

/** Wire the advisory store's holder writes to the table. */
export function followHolders(advisories: AdvisoryStore, model: ReadModel): void {
  advisories.onHolders = (holders) => model.holdersWritten(holders);
}
