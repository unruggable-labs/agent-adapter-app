import type { Address, Hex } from "viem";
import type { DatabaseSync } from "node:sqlite";
import { addressView, attestationView, collectionView, ensAgents, findIdentity, listAttestations, listCollections, listCollectionTokens, listIdentities, search, viewOf, type ChainScope } from "./queries.js";
import type { ChainStatus } from "./runtime.js";
import { BUCKETS, logVersion, METRICS, overview as statsOverview, projects as statsProjects, projectsCsv, series as statsSeries, windowFrom, type Bucket, type Metric, type ProjectRow } from "./stats.js";
import { ATTESTATION_TYPE_NAMES } from "./ubid.js";
import { normalize } from "viem/ens";
import type { EnsRecord } from "./ens.js";

/** The API core, host-agnostic. Everything it answers is indexed: the stores' folds of the event
 *  logs, and the advisories the view workers keep (views.ts). No request reads the chain.
 *  It answers for a list of chains - one for a chain's own site, several for the multichain
 *  explorer - and rows say which chain they're on. `?chain=a,b` narrows any request to those.
 *  Subpaths are relative, with their query string:
 *    overview · identities[?limit&offset&standard&registration&bound&holder&wallet&not&tokenId&q&sort&dir] · identity/<ubid>[?viewer=<addr>]
 *    history/<ubid>[?limit&offset] · search?q= · address/<addr> · wallet/<addr> · txref/<hash>
 *    attestations[?limit&offset&type&standard&attester&ubid&dir]
 *    collections[?limit&offset&q&sort=newest] · collection/<addr> (its tokens: identities?bound=<addr>)
 *    manifest/<tokenContract>/<tokenId> · ens · ens/<name> · ens/<name>/changed (ENS names as controllers, ens.ts)
 *    ens-names/<address> is answered by server.ts: it asks enswhois (ens-names.ts), and nothing here leaves the file
 *    attestation/<id> · stats/overview?from&to · stats/series?metric&bucket&from&to&by&project · stats/projects?...[&format=csv]
 *    stats/page?from&to&bucket (the overview, the page's seven series and its projects, in one)
 *  `identities` and `attestations` answer a page: { items, total, offset, limit }, 25 rows unless
 *  `limit` says otherwise (at most 200). See queries.ts. They used to answer the whole registry
 *  with no query string; at tens of thousands of records that was one request costing as much as
 *  thousands, so it's a page too now.
 *  Nothing answers with a list of unbounded length. Where one thing can have any number of others
 *  - an identity's reviews, an address's holdings and statements - the answer carries the first
 *  of them and how many there are, and the rest is paged at `identities` or `attestations` with a
 *  filter (queries.ts: ReputationView, addressView). `history` gives a record's newest 1,000.
 *  `stats/*` is per chain: with several chains it needs `?chain=` to name one. */

/** The most entries of one record's history in an answer. */
const HISTORY_MAX = 1000;

export interface ApiChain extends ChainScope {
  chainId: bigint;
  adapter: Address;
  /** The chain's SQLite file, where it has one: the stats are queries over its event log. */
  db?: DatabaseSync;
  /**
   * The chain's stats, worked out somewhere other than the thread that answers requests
   * (stats-aside.ts); the subpath is this API's own (`stats/page?...`). Rejects where it can't,
   * and the answer is then worked out here.
   */
  statsAside?: (sub: string) => Promise<ApiResponse>;
  status(): ChainStatus;
}

export function toJson(value: unknown): string {
  return JSON.stringify(value, (_k, v) =>
    typeof v === "bigint" ? v.toString() : v instanceof Map ? Object.fromEntries(v) : v,
  );
}

export interface ApiResponse {
  status: number;
  body: string; // JSON unless `type` says otherwise
  type?: string;
  /** Headers this answer carries besides the usual ones. */
  headers?: Record<string, string>;
}

/**
 * Stats answers, kept. Each is a count over the whole event log, a tenth of a second to a second
 * and a half of this one thread, and the stats page asks for twenty-seven of them at a time, again
 * every minute it is open: six seconds of work a look, during which nothing else was answered.
 * The counts only change when the chain's log does, so an answer is kept while the log is as it
 * was (stats.ts, `logVersion`: its events, its last block, its blocks still waiting for a time)
 * and for ten minutes at most.
 *
 * `staleMs` is for a running server (server.ts sets it): past keeping, an answer is still handed
 * out once more while its replacement is worked out after the response, so the page never waits
 * on the work. It is 0 for everything else - a test that adds an event and asks again gets the
 * new count.
 */
export const statsKeeping = { freshMs: 10 * 60_000, staleMs: 0, most: 2_000 };
const statsKept = new Map<string, { version: string; at: number; value: unknown; refreshing: boolean }>();
function keptStats<T>(db: DatabaseSync, key: string, make: () => T): T {
  const version = logVersion(db);
  const now = Date.now();
  const had = statsKept.get(key);
  const put = () => {
    const value = make();
    // Oldest out first: a Map keeps the order things were put in.
    statsKept.delete(key);
    if (statsKept.size >= statsKeeping.most) statsKept.delete(statsKept.keys().next().value!);
    statsKept.set(key, { version, at: Date.now(), value, refreshing: false });
    return value;
  };
  if (!had) return put();
  const age = now - had.at;
  if (had.version === version && age < statsKeeping.freshMs) return had.value as T;
  // Out of date. A running server hands it out once more and works out the new one afterwards.
  if (statsKeeping.staleMs === 0 || age >= statsKeeping.freshMs + statsKeeping.staleMs) return put();
  if (!had.refreshing) {
    had.refreshing = true;
    setImmediate(() => {
      try {
        put();
      } catch {
        had.refreshing = false;
      }
    });
  }
  return had.value as T;
}

/** A manifest older than this is asked to be read again when someone fetches it. */
const MANIFEST_STALE_MS = 12 * 3_600_000;

/** What someone typed or linked as an ENS name, normalised; null when it isn't one. */
function ensNameOf(raw: string): string | null {
  try {
    const typed = decodeURIComponent(raw).trim();
    const name = normalize(typed.includes(".") ? typed : `${typed}.eth`);
    return name && name.length <= 255 && !name.split(".").includes("") ? name : null;
  } catch {
    return null;
  }
}

/**
 * Everything known for an ENS name: each token of it something was bound to, the identities
 * bound to each, and the identity a link to the name should open - one whose token someone still
 * controls, before one left behind.
 */
export function ensName(all: ApiChain[], raw: string) {
  const name = ensNameOf(raw);
  const chain = all.find((c) => c.ens);
  if (!name || !chain?.ens) return null;
  const tokens = chain.ens.read.byName(name).map((r: EnsRecord) => ({
    contract: r.contract, tokenId: r.tokenId, version: r.version, state: r.state, current: r.current, at: r.at,
    identities: listIdentities([chain], new URLSearchParams({ bound: r.contract, tokenId: r.tokenId, limit: "20" })).items.map((i) => i.ubid),
  }));
  const live = tokens.find((t) => t.state === "ok" && t.identities.length) ?? tokens.find((t) => t.identities.length);
  return { name, chain: chain.slug, identity: live?.identities[0] ?? null, current: tokens[0]?.current ?? null, tokens };
}

/** Where /agents/<name> lands: the name's profile, or the wizard opened on the name when it has none. */
export function ensLanding(all: ApiChain[], raw: string): string | null {
  const found = ensName(all, raw);
  if (!found) return null;
  return found.identity ? `/identity/${found.identity}` : `/create?ens=${encodeURIComponent(found.name)}`;
}

function chainOverview(c: ApiChain) {
  const counts = c.store.registryCounts();
  const n = c.store.counts();
  return {
    chain: c.slug,
    label: c.label,
    chainId: c.chainId.toString(),
    adapter: c.adapter,
    /** Where the adapter went to v0.0.17, when the indexed history starts before it; null otherwise. */
    upgradeBlock: c.store.upgradeBlock,
    identities: n.identities,
    agents: n.agents,
    /** Distinct collections and contracts identities are bound to - one collection with a hundred agents counts once. */
    projects: counts.projects,
    /** Identities with an ERC-8004 agent minted; the rest are counterfactual claims. */
    registered: counts.registered,
    attestations: n.attestations,
    dropped: n.dropped,
    inertRevocations: n.inertRevocations,
    ...c.status(),
  };
}

export async function handleApi(all: ApiChain[], subpath: string): Promise<ApiResponse> {
  const [path, query = ""] = subpath.split("?");
  const params = new URLSearchParams(query);
  const parts = path.replace(/^\/+|\/+$/g, "").split("/");
  const [head, arg] = parts;

  // `?chain=` narrows; it isn't a filter the list endpoints should see as "a query".
  const wanted = params.get("chain")?.split(",").map((s) => s.trim()).filter(Boolean);
  params.delete("chain");
  const chains = wanted ? all.filter((c) => wanted.includes(c.slug)) : all;
  if (wanted && chains.length === 0) return { status: 400, body: toJson({ error: "unknown chain", chains: all.map((c) => c.slug) }) };

  // ENS names as controllers (ens.ts). These are about Ethereum whichever chains were asked for.
  if (head === "manifest") {
    // What an ENS-bound agent's URI points at. ens8004.xyz served this path first and registered
    // agents still name it, so the answers are its answers: the same JSON, the same errors.
    const [, contract, tokenId] = parts;
    const ens = all.find((c) => c.ens)?.ens;
    if (!contract || !/^0x[0-9a-fA-F]{40}$/.test(contract)) return { status: 400, body: toJson({ error: "invalid contract" }) };
    if (!tokenId || !/^\d{1,78}$/.test(tokenId)) return { status: 400, body: toJson({ error: "invalid tokenId" }) };
    const row = ens?.read.byToken(contract as Address, tokenId) ?? null;
    if (ens && (!row || Date.now() - row.at > MANIFEST_STALE_MS)) ens.want({ token: [contract.toLowerCase() as Address, tokenId] });
    if (!row?.manifest) return { status: 404, body: toJson({ error: "not found" }) };
    return { status: 200, body: toJson(row.manifest), headers: { "cache-control": "public, s-maxage=300, stale-while-revalidate=86400" } };
  }
  if (head === "ens" && !arg) return { status: 200, body: toJson(ensAgents(all, params)) };
  if (head === "ens" && arg) {
    const found = ensName(all, arg);
    if (!found) return { status: 400, body: toJson({ error: "not an ENS name", name: arg }) };
    // The name's records were just written (the app says so after a save): read them now.
    if (parts[2] === "changed") {
      all.find((c) => c.ens)?.ens?.want({ name: found.name });
      return { status: 202, body: toJson({ name: found.name }) };
    }
    return { status: 200, body: toJson(found) };
  }

  if (head === "overview") {
    const per = chains.map(chainOverview);
    const sum = (k: "identities" | "agents" | "projects" | "registered" | "attestations" | "dropped" | "inertRevocations") => per.reduce((n, o) => n + o[k], 0);
    // One chain: the shape a chain's own site always had, plus its status. Several: the totals,
    // with each chain's figures and status under `chains`; adapter and chainId belong to a chain.
    const one = per.length === 1 ? per[0] : null;
    return {
      status: 200,
      body: toJson({
        adapter: one?.adapter ?? null,
        chainId: one?.chainId ?? null,
        identities: sum("identities"),
        agents: sum("agents"),
        projects: sum("projects"),
        registered: sum("registered"),
        attestations: sum("attestations"),
        dropped: sum("dropped"),
        inertRevocations: sum("inertRevocations"),
        chains: per,
      }),
    };
  }
  if (head === "identities") {
    return { status: 200, body: toJson(listIdentities(chains, params)) };
  }
  if (head === "collections") {
    return { status: 200, body: toJson(listCollections(chains, params)) };
  }
  if (head === "collection" && arg) {
    if (!/^0x[0-9a-fA-F]{40}$/.test(arg)) return { status: 400, body: toJson({ error: "not an address", address: arg }) };
    if (parts[2] === "tokens") {
      // A contract is a collection on one chain: the first of the asked-for chains that has it.
      const c = chains.find((x) => collectionView([x], arg).length > 0);
      if (!c) return { status: 404, body: toJson({ error: "no identities are bound to this contract's tokens", address: arg.toLowerCase() }) };
      return { status: 200, body: toJson(listCollectionTokens(c, arg, params)) };
    }
    const rows = collectionView(chains, arg);
    if (!rows.length) return { status: 404, body: toJson({ error: "no identities are bound to this contract's tokens", address: arg.toLowerCase() }) };
    return { status: 200, body: toJson({ collections: rows }) };
  }
  if (head === "search") {
    return { status: 200, body: toJson({ hits: search(chains, params.get("q") ?? "") }) };
  }
  if (head === "address" && arg) {
    if (!/^0x[0-9a-fA-F]{40}$/.test(arg)) return { status: 400, body: toJson({ error: "not an address", address: arg }) };
    return { status: 200, body: toJson(addressView(chains, arg)) };
  }
  if (head === "identity" && arg) {
    const found = findIdentity(chains, arg);
    if (!found) return { status: 404, body: toJson({ error: "unknown identity", ubid: arg }) };
    found.c.views.requestCardRefresh(found.id);
    // `?viewer=<address>`: what that address has said about it, whatever the lists are cut to.
    const viewer = params.get("viewer");
    if (viewer !== null && !/^0x[0-9a-fA-F]{40}$/.test(viewer)) return { status: 400, body: toJson({ error: "viewer is not an address", viewer }) };
    return { status: 200, body: toJson(viewOf(found.c, found.id, { viewer: viewer ? (viewer.toLowerCase() as Address) : undefined })) };
  }
  if (head === "history" && arg) {
    // The audit trail: every event that touched this identity, in log order, dropped and
    // inert ones included. Empty for a UBID nothing has touched.
    const key = arg.toLowerCase() as Hex;
    const c = chains.find((x) => x.store.historyOf(key).length > 0);
    // In log order, as it always was. The newest `limit` of them (1,000 unless asked for fewer),
    // and `offset` steps back from the newest, for a record with a longer trail than that.
    const all = c?.store.historyOf(key) ?? [];
    const limit = Math.min(HISTORY_MAX, Math.max(1, Number.parseInt(params.get("limit") ?? "", 10) || HISTORY_MAX));
    const end = Math.max(0, all.length - Math.max(0, Number.parseInt(params.get("offset") ?? "", 10) || 0));
    return { status: 200, body: toJson(all.slice(Math.max(0, end - limit), end).map((h) => ({ ...h, order: { ...h.order, timestamp: c!.timeOf(h.order) } }))) };
  }
  if (head === "wallet" && arg) {
    // An address can be an agent, or operate one, on more than one chain: the first chain that
    // knows it answers, as a chain's own site always did, and `chains` lists every chain's answer.
    const a = arg.toLowerCase() as Address;
    const answers = chains.map((c) => ({ chain: c.slug, wallet: c.store.resolveWallet(a) })).filter((x) => x.wallet);
    const first = answers[0];
    return { status: 200, body: toJson(first ? { ...first.wallet, chain: first.chain, chains: answers.map((x) => ({ chain: x.chain, ...x.wallet })) } : null) };
  }
  if (head === "txref" && arg) {
    // Whether a transaction a statement cites exists, as the worker found it. A hash names a
    // transaction on one chain; with several, any chain that found it says found. null: not checked yet.
    if (!/^0x[0-9a-fA-F]{64}$/.test(arg)) return { status: 400, body: toJson({ error: "not a transaction hash", hash: arg }) };
    const answers = chains.map((c) => c.views.txRef(arg as Hex));
    const status = answers.includes("found") ? "found" : answers.includes("missing") ? "missing" : null;
    return { status: 200, body: toJson({ hash: arg.toLowerCase(), status }) };
  }
  if (head === "stats") {
    if (chains.length !== 1) return { status: 400, body: toJson({ error: "stats are per chain: name one with ?chain=", chains: chains.map((c) => c.slug) }) };
    const c = chains[0];
    if (!c.db) return { status: 503, body: toJson({ error: "stats need the event log; this indexer runs without one" }) };
    if (c.statsAside) {
      try {
        return await c.statsAside(`${parts.join("/")}?${params.toString()}`);
      } catch {
        // Not up, or not in time: worked out here, as it was before there was anywhere else.
      }
    }
    const db = c.db;
    const window = windowFrom(params);
    // Kept until the chain has new events (see `keptStats`). CSV is a download, made each time.
    const kept = <T,>(make: () => T): T => (params.get("format") === "csv" ? make() : keptStats(db, `${c.slug}|${arg}|${window.from}|${window.to}|${[...params].filter(([k]) => k !== "from" && k !== "to" && k !== "chain").sort().join("&")}`, make));
    if (arg === "overview") return { status: 200, body: toJson({ ...kept(() => statsOverview(db, c.store, window)), indexed: c.status(), generatedAt: Math.floor(Date.now() / 1000) }) };
    // Everything the stats page shows for one chain, in one answer: it used to be nine requests a
    // chain, twenty-seven a look, which a visitor's own fair-use allowance didn't stretch to.
    if (arg === "page") {
      const bucket = (params.get("bucket") ?? "day") as Bucket;
      if (!BUCKETS.includes(bucket)) return { status: 400, body: toJson({ error: "unknown bucket", buckets: BUCKETS }) };
      const made = kept(() => {
        const one = (metric: Metric) => statsSeries(db, metric, bucket, window);
        return {
          overview: statsOverview(db, c.store, window),
          series: { claims: one("claims"), registrations: one("registrations"), identities: one("identities"), attestations: statsSeries(db, "attestations", bucket, window, { type: true }), projects: one("projects"), users: one("users"), activeUsers: one("activeUsers"), operatingWallets: one("operatingWallets"), verifiedWallets: one("verifiedWallets") },
          projects: statsProjects(db, c.store, c.views, { window, limit: 500, offset: 0 }),
        };
      });
      return { status: 200, body: toJson({ ...made, overview: { ...made.overview, indexed: c.status(), generatedAt: Math.floor(Date.now() / 1000) } }) };
    }
    if (arg === "series") {
      const metric = (params.get("metric") ?? "identities") as Metric;
      const bucket = (params.get("bucket") ?? "day") as Bucket;
      if (!METRICS.includes(metric)) return { status: 400, body: toJson({ error: "unknown metric", metrics: METRICS }) };
      if (!BUCKETS.includes(bucket)) return { status: 400, body: toJson({ error: "unknown bucket", buckets: BUCKETS }) };
      const projects = params.get("project")?.split(",").filter((a) => /^0x[0-9a-fA-F]{40}$/.test(a)) as Address[] | undefined;
      const by = params.get("by") === "type" ? ({ type: true } as const) : projects?.length ? { projects: projects.slice(0, 8) } : undefined;
      return { status: 200, body: toJson(kept(() => statsSeries(db, metric, bucket, window, by))) };
    }
    if (arg === "projects") {
      const limit = Math.min(500, Math.max(1, Number(params.get("limit")) || 50));
      const page = kept(() => statsProjects(db, c.store, c.views, {
        window,
        standard: params.get("standard")?.split(",").filter(Boolean),
        registration: (params.get("registration") as "registered" | "counterfactual" | null) ?? undefined,
        active: params.get("active") === "1",
        q: params.get("q") ?? undefined,
        sort: (params.get("sort") as keyof ProjectRow | null) ?? undefined,
        dir: (params.get("dir") as "asc" | "desc" | null) ?? undefined,
        limit: params.get("format") === "csv" ? 10_000 : limit,
        offset: params.get("format") === "csv" ? 0 : Math.max(0, Number(params.get("offset")) || 0),
      }));
      if (params.get("format") === "csv") return { status: 200, body: projectsCsv(page.items), type: "text/csv; charset=utf-8" };
      return { status: 200, body: toJson(page) };
    }
    return { status: 404, body: toJson({ error: "not found" }) };
  }
  if (head === "attestation" && arg) {
    const v = attestationView(chains, arg as Hex);
    if (!v) return { status: 404, body: toJson({ error: "unknown attestation", attestationId: arg }) };
    return { status: 200, body: toJson(v) };
  }
  if (head === "attestations") {
    return { status: 200, body: toJson(listAttestations(chains, params)) };
  }

  return { status: 404, body: toJson({ error: "not found" }) };
}
