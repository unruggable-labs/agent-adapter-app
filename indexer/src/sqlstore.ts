import type { DatabaseSync } from "node:sqlite";
import type { Address, Hex } from "viem";
import type { Standard } from "./ubid.js";
import { decode } from "./codec.js";
import { Kept, statement } from "./statements.js";
import { StoreView, type AgentState, type AttestationRecord, type HistoryEntry, type IdentityState, type ProjectRollup, type WalletDesignation } from "./projection.js";

/**
 * The registry, read from the rows the fold writes (readmodel.ts) instead of from the fold's
 * memory. What it answers is what ProjectionStore answers - the same identity, the same
 * statements, and so (the rules being StoreView's, written once) the same reputation and the same
 * "who operates this address". A process that only answers requests holds one of these per chain
 * and nothing else of the registry: it starts as fast as a file opens, and holds what a request
 * touches, not everything.
 *
 * Every read is a lookup by key in the chain's SQLite file. Nothing here writes.
 */
export class SqlStore extends StoreView {
  constructor(
    private readonly db: DatabaseSync,
    readonly chainId: bigint,
    readonly adapter: Address,
    readonly upgradeBlock: bigint | null = null,
  ) {
    super();
    this.identities = new Kept(db, 20_000);
    this.about = new Kept(db, 20_000);
    this.reputations = new Kept(db, 20_000);
    this.designations = new Kept(db, 5_000);
    this.agents = new Kept(db, 20_000);
  }

  // What was read lately, until the file changes (statements.ts Kept).
  private readonly identities: Kept<Hex, IdentityState | undefined>;
  private readonly about: Kept<Hex, readonly AttestationRecord[]>;
  private readonly reputations: Kept<Hex, ReturnType<StoreView["reputation"]>>;
  private readonly designations: Kept<Address, WalletDesignation | null>;
  private readonly agents: Kept<string, AgentState | undefined>;


  identity(ubid: Hex): IdentityState | undefined {
    return this.identities.get(ubid, () => {
      const row = statement(this.db, "SELECT state FROM rm_identities WHERE ubid = ?").get(ubid) as { state: string } | undefined;
      return row ? decode<IdentityState>(row.state) : undefined;
    });
  }

  attestationsAbout(ubid: Hex): readonly AttestationRecord[] {
    return this.about.get(ubid, () =>
      (statement(this.db, "SELECT record FROM rm_attestations WHERE ubid = ? ORDER BY block, log_index").all(ubid) as { record: string }[]).map((r) => decode<AttestationRecord>(r.record)),
    );
  }

  /** The same rules, the answer kept: a reputation is asked for with every row of every list. */
  override reputation(ubid: Hex) {
    return this.reputations.get(ubid, () => super.reputation(ubid));
  }

  designation(address: Address): WalletDesignation | null {
    return this.designations.get(address, () => {
      const row = statement(this.db, "SELECT designation FROM rm_wallets WHERE address = ?").get(address) as { designation: string } | undefined;
      return row ? decode<WalletDesignation>(row.designation) : null;
    });
  }

  /** One statement by its id. */
  attestation(id: Hex): AttestationRecord | undefined {
    const row = statement(this.db, "SELECT record FROM rm_attestations WHERE attestation_id = ?").get(id) as { record: string } | undefined;
    return row ? decode<AttestationRecord>(row.record) : undefined;
  }

  /** Every event that touched a UBID, in log order; empty for one nothing has touched. */
  historyOf(ubid: Hex): HistoryEntry[] {
    return (statement(this.db, "SELECT entry FROM rm_history WHERE ubid = ? ORDER BY seq").all(ubid) as { entry: string }[]).map((r) => decode<HistoryEntry>(r.entry));
  }

  agent(agentId: bigint): AgentState | undefined {
    return this.agents.get(agentId.toString(), () => {
      const row = statement(this.db, "SELECT state FROM rm_agents WHERE agent_id = ?").get(agentId.toString()) as { state: string } | undefined;
      return row ? decode<AgentState>(row.state) : undefined;
    });
  }

  identityRefs(): Iterable<{ ubid: Hex; boundAddress: Address; standard: Standard }> {
    return statement(this.db, "SELECT ubid, bound AS boundAddress, standard FROM rm_identities ORDER BY created_block, created_index").all() as { ubid: Hex; boundAddress: Address; standard: Standard }[];
  }

  identitiesBoundTo(address: Address): IdentityState[] {
    return (statement(this.db, "SELECT state FROM rm_identities WHERE bound = ? ORDER BY created_block, created_index").all(address) as { state: string }[]).map((r) => decode<IdentityState>(r.state));
  }

  starCounts(bound?: Address): Map<Hex, number> {
    const rows = (bound
      ? statement(this.db, "SELECT ubid, stars FROM rm_identities WHERE bound = ? AND stars > 0").all(bound)
      : statement(this.db, "SELECT ubid, stars FROM rm_identities WHERE stars > 0").all()) as { ubid: Hex; stars: number }[];
    return new Map(rows.map((r) => [r.ubid, r.stars]));
  }

  /**
   * From the identities' own columns, down three indexes: asking each identity for its reputation
   * was a lookup and a parse for every one with a statement, fourteen thousand of them and a
   * second and a half on Ethereum each time the stats were made (31 Dec 2026).
   */
  projectRollup(): Map<Address, ProjectRollup> {
    const out = new Map<Address, ProjectRollup>();
    const of = (bound: Address) => {
      let p = out.get(bound);
      if (!p) out.set(bound, (p = { ubids: [], standards: [], stars: 0, ratingSum: 0, ratings: 0 }));
      return p;
    };
    // Newest first within a project (the index's order); turned round below.
    for (const r of statement(this.db, "SELECT bound, ubid FROM rm_identities ORDER BY bound, created_block DESC, created_index DESC").all() as { bound: Address; ubid: Hex }[]) of(r.bound).ubids.push(r.ubid);
    for (const p of out.values()) p.ubids.reverse();
    const standards = statement(this.db, "SELECT bound, standard, SUM(stars) AS stars, MIN(created_block * 1000000 + created_index) AS first FROM rm_identities GROUP BY bound, standard").all() as { bound: Address; standard: Standard; stars: number; first: number }[];
    for (const r of standards.sort((a, b) => a.first - b.first)) {
      const p = of(r.bound);
      p.standards.push(r.standard);
      p.stars += r.stars;
    }
    // A rating is a whole number, so an identity's average times its raters is their sum exactly.
    for (const r of statement(this.db, "SELECT bound, rating, raters FROM rm_identities WHERE raters > 0").all() as { bound: Address; rating: number | null; raters: number }[]) {
      const p = of(r.bound);
      p.ratingSum += Math.round((r.rating ?? 0) * r.raters);
      p.ratings += r.raters;
    }
    return out;
  }

  attestedUbids(): Set<Hex> {
    return new Set((statement(this.db, "SELECT DISTINCT ubid FROM rm_attestations").all() as { ubid: Hex }[]).map((r) => r.ubid));
  }

  registryCounts(): { projects: number; registered: number } {
    return statement(this.db, "SELECT COUNT(DISTINCT bound) AS projects, COALESCE(SUM(registration = 'registered'), 0) AS registered FROM rm_identities").get() as { projects: number; registered: number };
  }

  /** How many of each there are: the figures an overview gives. */
  counts(): { identities: number; attestations: number; agents: number; dropped: number; inertRevocations: number } {
    const n = (table: string) => (statement(this.db, `SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
    const kept = statement(this.db, "SELECT value FROM rm_meta WHERE key = 'counts'").get() as { value: string } | undefined;
    const other = kept ? (JSON.parse(kept.value) as { agents: number; dropped: number; inertRevocations: number }) : { agents: 0, dropped: 0, inertRevocations: 0 };
    return { identities: n("rm_identities"), attestations: n("rm_attestations"), ...other };
  }
}
