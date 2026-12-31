import type { DatabaseSync } from "node:sqlite";
import type { Address, Hex } from "viem";
import { shownPicture } from "./pictures.js";
import type { StoreView } from "./projection.js";
import { ATTESTATION_TYPE_NAMES, STANDARD_NAMES } from "./ubid.js";
import type { ViewReader } from "./views.js";

/**
 * How used is the adapter: counts over the event log, by time. Every answer is a window of time
 * on one chain; the page combines chains in the browser. They are counts of the event log's fact
 * columns and block timestamps (eventlog.ts) and nothing else. Events whose block has no timestamp
 * yet (the backfill after an upgrade) fall outside every window until it reaches them.
 *
 * Two ways to the same numbers. The SQL (`seriesSql`, `overviewSql`, `projectCountsSql`) is what
 * a count means, written once and plainly. But each is a pass over the whole log - a tenth of a
 * second to a second on the box - and the stats page needs dozens, on the API's one thread. So the
 * log's facts are read into memory once (`Facts`), a pass of a few tens of milliseconds redone
 * only when the log changes, and every count is then a loop over them: milliseconds. `series`,
 * `overview` and `projects` answer from the facts, and from the SQL for a log too long to hold
 * (`MAX_FACT_EVENTS`). The tests ask both and require the same answers - keep that true when a
 * count changes: change the SQL, then the facts.
 */

export type Bucket = "day" | "week" | "month";
export const BUCKETS: Bucket[] = ["day", "week", "month"];

export type Metric = "identities" | "registrations" | "claims" | "attestations" | "revocations" | "attesters" | "wallets" | "operatingWallets" | "verifiedWallets" | "active" | "references" | "projects" | "users" | "activeUsers";
export const METRICS: Metric[] = ["identities", "registrations", "claims", "attestations", "revocations", "attesters", "wallets", "operatingWallets", "verifiedWallets", "active", "references", "projects", "users", "activeUsers"];

/** [from, to) in unix seconds. */
export interface Window {
  from: number;
  to: number;
}

/** Events that bring an identity into being or touch its record - the first of these per UBID is its creation. */
const CREATING = [
  "CounterfactualAgentRegistered",
  "CounterfactualAgentURISet",
  "CounterfactualMetadataSet",
  "CounterfactualMetadataBatchSet",
  "CounterfactualAgentWalletSet",
  "CounterfactualAgentWalletUnset",
  "AgentBound",
  "AgentURISet",
  "MetadataSet",
  "AgentWalletSet",
  "AgentWalletUnset",
];
const WALLET_LINKS = ["WalletUBIDSet", "AgentWalletSet", "CounterfactualAgentWalletSet"];
/**
 * Each profile with an operating wallet that pointed back, and the block the link first held both
 * ways: the profile named the wallet (CounterfactualAgentWalletSet) and that same wallet named the
 * profile (WalletUBIDSet), whichever came second. It is when the link was first made - a profile
 * that later changes its wallet, or a wallet that later points elsewhere, was still verified then.
 */
const VERIFIED = `(SELECT s.ubid AS ubid, MIN(MAX(s.block_number, p.block_number)) AS block_number FROM
  (SELECT ubid, lower(json_extract(args, '$.newWallet')) AS wallet, MIN(block_number) AS block_number FROM events WHERE event_name = 'CounterfactualAgentWalletSet' AND ubid IS NOT NULL GROUP BY ubid, wallet) s
  JOIN (SELECT ubid, actor AS wallet, MIN(block_number) AS block_number FROM events WHERE event_name = 'WalletUBIDSet' AND ubid IS NOT NULL AND actor IS NOT NULL GROUP BY ubid, actor) p
    ON p.ubid = s.ubid AND p.wallet = s.wallet GROUP BY s.ubid)`;
const WALLET_SIDES = ["CounterfactualAgentWalletSet", "WalletUBIDSet"];
const list = (names: string[]) => names.map((n) => `'${n}'`).join(",");

/** The SQL that names a bucket from a block timestamp. Weeks start on Monday. */
function bucketExpr(bucket: Bucket): string {
  switch (bucket) {
    case "day":
      return "date(b.timestamp, 'unixepoch')";
    case "week":
      return "date(b.timestamp, 'unixepoch', '-6 days', 'weekday 1')";
    case "month":
      return "strftime('%Y-%m-01', b.timestamp, 'unixepoch')";
  }
}

/** The rows a metric counts: a FROM clause over events e joined to blocks b, and what to count. */
function metricSql(metric: Metric): { from: string; count: string } {
  const base = "events e JOIN blocks b ON b.number = e.block_number";
  switch (metric) {
    case "identities":
      // The first creating event per UBID, with that event's block.
      return {
        from: `(SELECT ubid, MIN(block_number) AS block_number FROM events WHERE ubid IS NOT NULL AND event_name IN (${list(CREATING)}) GROUP BY ubid) c JOIN events e ON e.ubid = c.ubid AND e.block_number = c.block_number AND e.event_name IN (${list(CREATING)}) JOIN blocks b ON b.number = e.block_number`,
        count: "COUNT(DISTINCT e.ubid)",
      };
    case "claims":
      return {
        from: `(SELECT ubid, MIN(block_number) AS block_number FROM events WHERE event_name = 'CounterfactualAgentRegistered' GROUP BY ubid) c JOIN events e ON e.ubid = c.ubid AND e.block_number = c.block_number AND e.event_name = 'CounterfactualAgentRegistered' JOIN blocks b ON b.number = e.block_number`,
        count: "COUNT(DISTINCT e.ubid)",
      };
    case "references":
      return {
        from: `(SELECT ubid, MIN(block_number) AS block_number FROM events WHERE event_name = 'Attested' AND ubid IS NOT NULL AND ubid NOT IN (SELECT ubid FROM events WHERE ubid IS NOT NULL AND event_name IN (${list(CREATING)})) GROUP BY ubid) c JOIN events e ON e.ubid = c.ubid AND e.block_number = c.block_number AND e.event_name = 'Attested' JOIN blocks b ON b.number = e.block_number`,
        count: "COUNT(DISTINCT e.ubid)",
      };
    case "registrations":
      return { from: `${base} AND e.event_name = 'AgentBound'`, count: "COUNT(*)" };
    case "attestations":
      return { from: `${base} AND e.event_name = 'Attested'`, count: "COUNT(*)" };
    case "revocations":
      return { from: `${base} AND e.event_name = 'AttestationRevoked'`, count: "COUNT(*)" };
    case "attesters":
      return { from: `${base} AND e.event_name = 'Attested'`, count: "COUNT(DISTINCT e.actor)" };
    case "wallets":
      return { from: `${base} AND e.event_name IN (${list(WALLET_LINKS)})`, count: "COUNT(*)" };
    case "operatingWallets":
      // Profiles naming an operating wallet, at the first time each did.
      return {
        from: `(SELECT ubid, MIN(block_number) AS block_number FROM events WHERE event_name = 'CounterfactualAgentWalletSet' AND ubid IS NOT NULL GROUP BY ubid) c JOIN events e ON e.ubid = c.ubid AND e.block_number = c.block_number AND e.event_name = 'CounterfactualAgentWalletSet' JOIN blocks b ON b.number = e.block_number`,
        count: "COUNT(DISTINCT e.ubid)",
      };
    case "verifiedWallets":
      // Profiles whose operating wallet pointed back, at the block the link first held both ways.
      return {
        from: `${VERIFIED} c JOIN events e ON e.ubid = c.ubid AND e.block_number = c.block_number AND e.event_name IN (${list(WALLET_SIDES)}) JOIN blocks b ON b.number = e.block_number`,
        count: "COUNT(DISTINCT e.ubid)",
      };
    case "active":
      return { from: base, count: "COUNT(DISTINCT e.ubid)" };
    case "projects":
      // New projects: each contract or address identities are bound to, at the block its first identity came to be.
      return {
        from: `(SELECT bound_address, MIN(block_number) AS block_number FROM events WHERE bound_address IS NOT NULL AND event_name IN (${list(CREATING)}) GROUP BY bound_address) c JOIN blocks b ON b.number = c.block_number`,
        count: "COUNT(*)",
      };
    case "users":
      // New wallets: each address that has done anything here (registered, set, attested), at its first event.
      return { from: "(SELECT actor, MIN(block_number) AS block_number FROM events WHERE actor IS NOT NULL GROUP BY actor) c JOIN blocks b ON b.number = c.block_number", count: "COUNT(*)" };
    case "activeUsers":
      // Wallets that did something in the bucket: the same address counts once in each bucket it is active in.
      return { from: `${base} AND e.actor IS NOT NULL`, count: "COUNT(DISTINCT e.actor)" };
  }
}

/** Metrics keyed by UBID rather than bound address; grouping them by project goes through the UBID map. */
const UBID_KEYED = new Set<Metric>(["attestations", "revocations", "attesters", "active", "references"]);
/** The UBID → bound address map. */
const BOUND_OF = "(SELECT ubid, MIN(bound_address) AS bound_address FROM events WHERE ubid IS NOT NULL AND bound_address IS NOT NULL GROUP BY ubid)";

export interface Point {
  t: string;
  v: number;
}
export interface Series {
  key: string;
  points: Point[];
}

/** One metric per bucket across a window, zero-filled. `by` splits it: by attestation type, or by
 *  project for the given bound addresses (the total is always the first series). */
export function series(
  db: DatabaseSync,
  metric: Metric,
  bucket: Bucket,
  window: Window,
  by?: { type: true } | { projects: Address[] },
): { metric: Metric; bucket: Bucket; from: number; to: number; series: Series[] } {
  const facts = factsOf(db);
  return facts ? seriesFacts(facts, metric, bucket, window, by) : seriesSql(db, metric, bucket, window, by);
}

/** `series`, as SQL: what each count means. */
export function seriesSql(
  db: DatabaseSync,
  metric: Metric,
  bucket: Bucket,
  window: Window,
  by?: { type: true } | { projects: Address[] },
): { metric: Metric; bucket: Bucket; from: number; to: number; series: Series[] } {
  const m = metricSql(metric);
  const t = bucketExpr(bucket);
  const where = "b.timestamp >= ? AND b.timestamp < ?";
  const out: Series[] = [];
  const total = db.prepare(`SELECT ${t} AS t, ${m.count} AS v FROM ${m.from} WHERE ${where} GROUP BY t ORDER BY t`).all(window.from, window.to) as unknown as Point[];
  out.push({ key: "total", points: fill(total, bucket, window) });
  if (by && "type" in by && metric === "attestations") {
    const rows = db.prepare(`SELECT e.attestation_type AS k, ${t} AS t, COUNT(*) AS v FROM ${m.from} WHERE ${where} GROUP BY k, t ORDER BY k, t`).all(window.from, window.to) as { k: number; t: string; v: number }[];
    for (const [k, pts] of groupBy(rows, (r) => ATTESTATION_TYPE_NAMES[r.k] ?? String(r.k))) out.push({ key: k, points: fill(pts, bucket, window) });
  } else if (by && "projects" in by && by.projects.length) {
    const keyed = UBID_KEYED.has(metric) ? `${m.from} JOIN ${BOUND_OF} p ON p.ubid = e.ubid` : m.from;
    const col = UBID_KEYED.has(metric) ? "p.bound_address" : "e.bound_address";
    const marks = by.projects.map(() => "?").join(",");
    const rows = db
      .prepare(`SELECT ${col} AS k, ${t} AS t, ${m.count} AS v FROM ${keyed} WHERE ${where} AND ${col} IN (${marks}) GROUP BY k, t ORDER BY k, t`)
      .all(window.from, window.to, ...by.projects.map((a) => a.toLowerCase())) as { k: string; t: string; v: number }[];
    const got = new Map(groupBy(rows, (r) => r.k));
    for (const a of by.projects) out.push({ key: a.toLowerCase(), points: fill(got.get(a.toLowerCase()) ?? [], bucket, window) });
  }
  return { metric, bucket, from: window.from, to: window.to, series: out };
}

function groupBy<T extends { t: string; v: number }>(rows: T[], key: (r: T) => string): [string, Point[]][] {
  const m = new Map<string, Point[]>();
  for (const r of rows) {
    const k = key(r);
    const pts = m.get(k) ?? [];
    pts.push({ t: r.t, v: r.v });
    m.set(k, pts);
  }
  return [...m];
}

/** Every bucket in the window, in order, zero where nothing happened. */
export function fill(points: Point[], bucket: Bucket, window: Window): Point[] {
  const have = new Map(points.map((p) => [p.t, p.v]));
  const out: Point[] = [];
  let d = startOfBucket(new Date(window.from * 1000), bucket);
  const end = new Date(window.to * 1000);
  // windowFrom keeps a window to years, not millennia; this is the second lock on the same door.
  while (d < end && out.length < MAX_BUCKETS) {
    const key = d.toISOString().slice(0, 10);
    out.push({ t: key, v: have.get(key) ?? 0 });
    d = next(d, bucket);
  }
  return out;
}

function startOfBucket(d: Date, bucket: Bucket): Date {
  const x = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  if (bucket === "week") x.setUTCDate(x.getUTCDate() - ((x.getUTCDay() + 6) % 7));
  if (bucket === "month") x.setUTCDate(1);
  return x;
}
function next(d: Date, bucket: Bucket): Date {
  const x = new Date(d);
  if (bucket === "day") x.setUTCDate(x.getUTCDate() + 1);
  if (bucket === "week") x.setUTCDate(x.getUTCDate() + 7);
  if (bucket === "month") x.setUTCMonth(x.getUTCMonth() + 1);
  return x;
}

export interface Figure {
  value: number;
  /** The same count over the window of the same length just before. */
  prior: number;
}

/** What an overview takes from the log: how to count a metric in a window, and the log's own span. */
interface LogCounts {
  count(metric: Metric, w: Window): number;
  newProjects(w: Window): number;
  span: { first: number | null; last: number | null };
  unstamped: number;
  events: number;
}

function logCountsSql(db: DatabaseSync): LogCounts {
  return {
    count: (metric, w) => {
      const m = metricSql(metric);
      return (db.prepare(`SELECT ${m.count} AS v FROM ${m.from} WHERE b.timestamp >= ? AND b.timestamp < ?`).get(w.from, w.to) as { v: number }).v;
    },
    newProjects: (w) =>
      (db.prepare(`SELECT COUNT(*) AS v FROM (SELECT e.bound_address, MIN(b.timestamp) AS first FROM events e JOIN blocks b ON b.number = e.block_number WHERE e.bound_address IS NOT NULL AND e.event_name IN (${list(CREATING)}) GROUP BY e.bound_address) WHERE first >= ? AND first < ?`).get(w.from, w.to) as { v: number }).v,
    span: db.prepare("SELECT MIN(b.timestamp) AS first, MAX(b.timestamp) AS last FROM events e JOIN blocks b ON b.number = e.block_number").get() as { first: number | null; last: number | null },
    unstamped: (db.prepare("SELECT COUNT(DISTINCT e.block_number) AS n FROM events e JOIN blocks b ON b.number = e.block_number WHERE b.timestamp IS NULL").get() as { n: number }).n,
    events: (db.prepare("SELECT COUNT(*) AS n FROM events").get() as { n: number }).n,
  };
}

/** The tiles: each metric over the window and over the window before it, plus the all-time totals. */
export function overview(db: DatabaseSync, store: StoreView, window: Window) {
  const facts = factsOf(db);
  return overviewFrom(facts ? logCountsFacts(facts) : logCountsSql(db), store, window);
}

/** `overview`, from the SQL. */
export function overviewSql(db: DatabaseSync, store: StoreView, window: Window) {
  return overviewFrom(logCountsSql(db), store, window);
}

function overviewFrom({ count, newProjects, span, unstamped, events }: LogCounts, store: StoreView, window: Window) {
  const len = window.to - window.from;
  const prior: Window = { from: window.from - len, to: window.from };
  // A window before the first event has nothing in it ("All" always has one before it): not asked, which halves the work.
  const empty = (w: Window) => span.first === null || w.to <= span.first;
  const counted = store.counts();
  const registry = store.registryCounts();
  const figures: Record<string, Figure> = {};
  for (const metric of METRICS) figures[metric] = { value: empty(window) ? 0 : count(metric, window), prior: empty(prior) ? 0 : count(metric, prior) };
  figures.projects = { value: empty(window) ? 0 : newProjects(window), prior: empty(prior) ? 0 : newProjects(prior) };
  return {
    from: window.from,
    to: window.to,
    figures,
    totals: {
      identities: counted.identities,
      registered: registry.registered,
      projects: registry.projects,
      attestations: counted.attestations,
      events,
      firstEvent: span.first,
      lastEvent: span.last,
      /** Event blocks still waiting for a timestamp - the figures above miss them until the backfill reaches them. */
      blocksWithoutTimestamp: unstamped,
    },
  };
}

export interface ProjectRow {
  address: Address;
  name: string | null;
  image: string | null;
  website: string | null;
  standards: string[];
  identities: number;
  registered: number;
  attestations: number;
  attesters: number;
  /** Its profiles whose operating wallet pointed back: the link was made both ways, at some time. */
  verifiedWallets: number;
  ratingAverage: number | null;
  ratings: number;
  stars: number;
  firstSeen: number | null;
  lastEvent: number | null;
  trustVerdict: string | null;
}

export interface ProjectsQuery {
  window: Window;
  standard?: string[];
  registration?: "registered" | "counterfactual";
  /** Only projects with an event inside the window. */
  active?: boolean;
  q?: string;
  sort?: keyof ProjectRow;
  dir?: "asc" | "desc";
  limit: number;
  offset: number;
}

/**
 * One row per project - a collection or contract identities are bound to - with its counts from
 * the log and its name, picture, reputation and trust base from the store and the view cache.
 * Reputation is folded only for identities that have statements, so a registry of thousands of
 * quiet identities costs nothing here.
 */
export function projects(db: DatabaseSync, store: StoreView, views: ViewReader, q: ProjectsQuery): { items: ProjectRow[]; total: number; offset: number; limit: number } {
  const facts = factsOf(db);
  return projectsFrom(facts ? facts.projects() : projectCountsSql(db), store, views, q);
}

/** `projects`, from the SQL. */
export function projectsSql(db: DatabaseSync, store: StoreView, views: ViewReader, q: ProjectsQuery): { items: ProjectRow[]; total: number; offset: number; limit: number } {
  return projectsFrom(projectCountsSql(db), store, views, q);
}

/** What the projects table takes from the log, a project (a bound address) at a time. */
interface ProjectCounts {
  counts: { address: Address; identities: number; first_seen: number | null; last_event: number | null }[];
  registered: Map<Address, number>;
  statements: Map<Address, { n: number; attesters: number }>;
  verified: Map<Address, number>;
  lastAny: Map<Address, number | null>;
}

function projectCountsSql(db: DatabaseSync): ProjectCounts {
  const counts = db
    .prepare(
      `SELECT e.bound_address AS address, COUNT(DISTINCT e.ubid) AS identities, MIN(b.timestamp) AS first_seen, MAX(b.timestamp) AS last_event
       FROM events e JOIN blocks b ON b.number = e.block_number
       WHERE e.bound_address IS NOT NULL AND e.event_name IN (${list(CREATING)}) GROUP BY e.bound_address`,
    )
    .all() as { address: Address; identities: number; first_seen: number | null; last_event: number | null }[];
  const registered = new Map(
    (db.prepare("SELECT bound_address AS address, COUNT(DISTINCT ubid) AS n FROM events WHERE event_name = 'AgentBound' AND bound_address IS NOT NULL GROUP BY bound_address").all() as { address: Address; n: number }[]).map((r) => [r.address, r.n]),
  );
  const statements = new Map(
    (db.prepare(`SELECT p.bound_address AS address, COUNT(*) AS n, COUNT(DISTINCT e.actor) AS attesters FROM events e JOIN ${BOUND_OF} p ON p.ubid = e.ubid WHERE e.event_name = 'Attested' GROUP BY p.bound_address`).all() as { address: Address; n: number; attesters: number }[]).map((r) => [r.address, r]),
  );
  // Last event of any kind, statements included, per project.
  const lastAny = new Map(
    (db.prepare(`SELECT COALESCE(e.bound_address, p.bound_address) AS address, MAX(b.timestamp) AS last FROM events e LEFT JOIN ${BOUND_OF} p ON p.ubid = e.ubid JOIN blocks b ON b.number = e.block_number WHERE COALESCE(e.bound_address, p.bound_address) IS NOT NULL GROUP BY address`).all() as { address: Address; last: number | null }[]).map((r) => [r.address, r.last]),
  );
  const verified = new Map(
    (db.prepare(`SELECT e.bound_address AS address, COUNT(DISTINCT e.ubid) AS n FROM ${VERIFIED} c JOIN events e ON e.ubid = c.ubid AND e.event_name IN (${list(WALLET_SIDES)}) WHERE e.bound_address IS NOT NULL GROUP BY e.bound_address`).all() as { address: Address; n: number }[]).map((r) => [r.address, r.n]),
  );
  return { counts, registered, statements, verified, lastAny };
}

function projectsFrom({ counts, registered, statements, verified, lastAny }: ProjectCounts, store: StoreView, views: ViewReader, q: ProjectsQuery): { items: ProjectRow[]; total: number; offset: number; limit: number } {

  // From the store: each project's identities, standards, stars and ratings, added up once.
  const byProject = store.projectRollup();

  let rows: ProjectRow[] = counts.map((c) => {
    const p = byProject.get(c.address);
    // Name, picture and trust base are per address, so any identity of the project whose chain
    // facts the worker has read will do - right after a boot that is the newest, not the oldest.
    const read = p?.ubids.find((u) => views.advisoryOf(u) !== null) ?? p?.ubids[0];
    const sample = read ? store.identity(read) : undefined;
    const summary = sample ? views.summary(sample) : null;
    const advisory = sample ? views.advisoryOf(sample.ubid) : null;
    const ratingSum = p?.ratingSum ?? 0;
    const ratings = p?.ratings ?? 0;
    const stars = p?.stars ?? 0;
    const s = statements.get(c.address);
    return {
      address: c.address,
      name: advisory?.collection?.name ?? summary?.contractName ?? null,
      image: shownPicture(advisory?.collection?.image ?? summary?.card?.image ?? null),
      website: advisory?.collection?.externalLink ?? null,
      standards: (p?.standards ?? []).map((s) => STANDARD_NAMES[s]),
      identities: c.identities,
      registered: registered.get(c.address) ?? 0,
      attestations: s?.n ?? 0,
      attesters: s?.attesters ?? 0,
      verifiedWallets: verified.get(c.address) ?? 0,
      ratingAverage: ratings ? ratingSum / ratings : null,
      ratings,
      stars,
      firstSeen: c.first_seen,
      lastEvent: lastAny.get(c.address) ?? c.last_event,
      trustVerdict: advisory?.trustBase?.verdict ?? null,
    };
  });

  if (q.standard?.length) rows = rows.filter((r) => r.standards.some((s) => q.standard!.includes(s)));
  if (q.registration === "registered") rows = rows.filter((r) => r.registered > 0);
  if (q.registration === "counterfactual") rows = rows.filter((r) => r.registered === 0);
  if (q.active) rows = rows.filter((r) => r.lastEvent !== null && r.lastEvent >= q.window.from && r.lastEvent < q.window.to);
  if (q.q) {
    const needle = q.q.trim().toLowerCase();
    rows = rows.filter((r) => r.address.includes(needle) || (r.name ?? "").toLowerCase().includes(needle));
  }
  const sort = q.sort ?? "lastEvent";
  const dir = q.dir ?? "desc";
  rows.sort((a, b) => {
    const x = a[sort];
    const y = b[sort];
    // A project with no value here (its blocks not dated yet, no rating) goes last, whichever way the column runs.
    const nx = x === null || x === undefined, ny = y === null || y === undefined;
    if (nx || ny) return nx === ny ? 0 : nx ? 1 : -1;
    const cmp = typeof x === "number" && typeof y === "number" ? x - y : String(x).localeCompare(String(y));
    return dir === "asc" ? cmp : -cmp;
  });
  return { items: rows.slice(q.offset, q.offset + q.limit), total: rows.length, offset: q.offset, limit: q.limit };
}

/** The projects table as CSV, one line per row, for a spreadsheet. */
export function projectsCsv(rows: ProjectRow[]): string {
  const cols: (keyof ProjectRow)[] = ["address", "name", "standards", "identities", "registered", "attestations", "attesters", "ratingAverage", "ratings", "stars", "firstSeen", "lastEvent", "trustVerdict", "website", "verifiedWallets"];
  const cell = (v: unknown) => {
    const s = Array.isArray(v) ? v.join("|") : v === null || v === undefined ? "" : String(v);
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return [cols.join(","), ...rows.map((r) => cols.map((c) => cell(r[c])).join(","))].join("\n") + "\n";
}

/** Parse a window from query parameters: `from` and `to` as unix seconds; defaults to the last 30 days. */
export function windowFrom(p: URLSearchParams, now = Math.floor(Date.now() / 1000)): Window {
  // Kept between the first chain we could index and tomorrow: a series makes a point per bucket
  // in the window, so a window to the year 250000 was one request filling the heap.
  const clamp = (n: number) => Math.min(Math.max(Math.floor(n), EARLIEST), now + 86400);
  const asked = (key: string) => { const n = Number(p.get(key)); return Number.isFinite(n) && n > 0 ? clamp(n) : null; };
  const to = asked("to") ?? now;
  const from = asked("from") ?? to - 30 * 86400;
  return { from: Math.min(from, to - 1), to };
}

/** 1 Jan 2015, before any chain here had a block worth counting. */
const EARLIEST = 1_420_070_400;
/** The most points a series fills: 20 years of days. */
const MAX_BUCKETS = 7_500;

// ------------------------------------------------------------------------------ the facts

/** The bucket a time falls in, by name - what `bucketExpr` makes of it in SQL. Worked out once a day there is. */
const bucketNames: Record<Bucket, Map<number, string>> = { day: new Map(), week: new Map(), month: new Map() };
function bucketOf(ts: number, bucket: Bucket): string {
  const day = Math.floor(ts / 86400);
  const names = bucketNames[bucket];
  let name = names.get(day);
  if (name === undefined) names.set(day, (name = startOfBucket(new Date(day * 86_400_000), bucket).toISOString().slice(0, 10)));
  return name;
}

/** Past this many events the facts aren't held in memory and the counts are the SQL's, slower and the same. */
export const MAX_FACT_EVENTS = 2_000_000;

/**
 * What the log is now, cheaply: how many events, the last block, and how many blocks still wait
 * for a timestamp (the backfill gives a block its time without adding an event). A count made
 * from the log is good while this is the same.
 */
export function logVersion(db: DatabaseSync): string {
  // The two counts are a pass over each table - a couple of milliseconds, which is more than a
  // count from the facts takes. So they are made again only when the file may have changed:
  // SQLite counts the commits other connections make (data_version) and the rows this one has
  // changed (total_changes), and neither moves otherwise.
  const moved = db.prepare("SELECT total_changes() AS own").get() as { own: number };
  const others = db.prepare("PRAGMA data_version").get() as { data_version: number };
  const mark = `${others.data_version}:${moved.own}`;
  const had = versions.get(db);
  if (had && had.mark === mark) return had.version;
  const e = db.prepare("SELECT COUNT(*) AS n, MAX(block_number) AS last FROM events").get() as { n: number; last: number | null };
  const b = db.prepare("SELECT COUNT(*) AS n FROM blocks WHERE timestamp IS NULL").get() as { n: number };
  const version = `${e.n}:${e.last}:${b.n}`;
  versions.set(db, { mark, version });
  return version;
}
const versions = new WeakMap<DatabaseSync, { mark: string; version: string }>();

const held = new WeakMap<DatabaseSync, { version: string; facts: Facts | null }>();
/** The log's facts in memory, read again when the log has changed. Null for a log too long to hold. */
export function factsOf(db: DatabaseSync): Facts | null {
  const version = logVersion(db);
  const had = held.get(db);
  if (had && had.version === version) return had.facts;
  const facts = Number(version.slice(0, version.indexOf(":"))) > MAX_FACT_EVENTS ? null : new Facts(db);
  held.set(db, { version, facts });
  return facts;
}

/** An event's facts. `ts` is null when its block has no timestamp yet; `block` says whether it has a row in `blocks` at all. */
interface Fact {
  number: number;
  ts: number | null;
  block: boolean;
  name: string;
  ubid: string | null;
  bound: string | null;
  actor: string | null;
  type: number | null;
  /** The wallet a CounterfactualAgentWalletSet names; null on every other event. */
  wallet: string | null;
}

/** Something a metric counts: when, what makes two of them the same one (for a count of distinct things), and whose it is. */
interface Counted {
  ts: number | null;
  /** The thing counted once however often it appears; null is not counted, as SQL's COUNT(DISTINCT x) skips NULL. */
  one?: string | null;
  /** The bound address a split by project puts it under. */
  project: string | null | undefined;
  type?: number | null;
}

const CREATES = new Set(CREATING);
const LINKS = new Set(WALLET_LINKS);
/** Metrics that count distinct things, not rows. */
const DISTINCT = new Set<Metric>(["identities", "claims", "references", "attesters", "operatingWallets", "verifiedWallets", "active", "activeUsers"]);

/**
 * The event log's facts, in memory, in log order, and each metric's rows worked out from them
 * once. Every method here says the same as the SQL it stands in for, NULLs and all: a join to
 * `blocks` drops an event whose block has no row, a window drops one whose block has no time, a
 * count of distinct things skips those with none.
 */
export class Facts {
  private readonly rows: Fact[];
  private readonly timeOf = new Map<number, number | null>();
  /** UBID to the bound address it is counted under: the smallest it was ever given, as BOUND_OF says. */
  private readonly boundOf = new Map<string, string>();
  private readonly counted = new Map<Metric, Counted[]>();
  private made: ProjectCounts | null = null;

  constructor(db: DatabaseSync) {
    // Three plain reads, put together here. As one query - the events joined to their blocks,
    // the wallet taken from each event's arguments where it has one - it opened every event's
    // arguments to look, and took three times as long.
    const read = db
      .prepare("SELECT block_number AS number, log_index AS at, event_name AS name, ubid, bound_address AS bound, actor, attestation_type AS type FROM events ORDER BY block_number, log_index")
      .all() as { number: number; at: number; name: string; ubid: string | null; bound: string | null; actor: string | null; type: number | null }[];
    const blocks = new Map((db.prepare("SELECT number, timestamp FROM blocks").all() as { number: number; timestamp: number | null }[]).map((b) => [b.number, b.timestamp]));
    const wallets = new Map((db.prepare("SELECT block_number AS number, log_index AS at, lower(json_extract(args, '$.newWallet')) AS wallet FROM events WHERE event_name = 'CounterfactualAgentWalletSet'").all() as { number: number; at: number; wallet: string | null }[]).map((w) => [`${w.number}:${w.at}`, w.wallet]));
    this.rows = read.map((r) => {
      const block = blocks.has(r.number);
      return { number: r.number, ts: block ? blocks.get(r.number)! : null, block, name: r.name, ubid: r.ubid, bound: r.bound, actor: r.actor, type: r.type, wallet: r.name === "CounterfactualAgentWalletSet" ? wallets.get(`${r.number}:${r.at}`) ?? null : null };
    });
    for (const r of this.rows) {
      if (r.block) this.timeOf.set(r.number, r.ts);
      if (r.ubid !== null && r.bound !== null) {
        const had = this.boundOf.get(r.ubid);
        if (had === undefined || r.bound < had) this.boundOf.set(r.ubid, r.bound);
      }
    }
  }

  /** The first block each key appears in, among the rows that pass. */
  private firstBlock(key: (r: Fact) => string | null, pass: (r: Fact) => boolean): Map<string, number> {
    const first = new Map<string, number>();
    for (const r of this.rows) {
      if (!pass(r)) continue;
      const k = key(r);
      // In log order, so the first seen is the smallest block.
      if (k !== null && !first.has(k)) first.set(k, r.number);
    }
    return first;
  }

  /** `VERIFIED`: each profile whose operating wallet pointed back, and the block the link first held both ways. */
  private verifiedAt(): Map<string, number> {
    // Each side's first block per profile and wallet; a pair with both is verified from the later one.
    const named = new Map<string, number>();
    const pointed = new Map<string, number>();
    for (const r of this.rows) {
      if (r.ubid === null) continue;
      if (r.name === "CounterfactualAgentWalletSet" && !named.has(`${r.ubid}|${r.wallet}`)) named.set(`${r.ubid}|${r.wallet}`, r.number);
      if (r.name === "WalletUBIDSet" && r.actor !== null && !pointed.has(`${r.ubid}|${r.actor}`)) pointed.set(`${r.ubid}|${r.actor}`, r.number);
    }
    const at = new Map<string, number>();
    for (const [pair, n] of named) {
      const back = pointed.get(pair);
      if (back === undefined) continue;
      const ubid = pair.slice(0, pair.indexOf("|"));
      const both = Math.max(n, back);
      if (!at.has(ubid) || both < at.get(ubid)!) at.set(ubid, both);
    }
    return at;
  }

  /** The rows a metric counts, each joined to its block: `metricSql`, row for row. */
  private of(metric: Metric): Counted[] {
    const had = this.counted.get(metric);
    if (had) return had;
    const out: Counted[] = [];
    const joined = (r: Fact) => r.block;
    const under = (ubid: string | null) => (ubid === null ? undefined : this.boundOf.get(ubid));
    /** Each UBID at the first block it has a passing event in: every passing event of its in that block. */
    const firsts = (pass: (r: Fact) => boolean, project: (r: Fact) => string | null | undefined) => {
      const first = this.firstBlock((r) => r.ubid, pass);
      for (const r of this.rows) if (pass(r) && r.ubid !== null && first.get(r.ubid) === r.number && joined(r)) out.push({ ts: r.ts, one: r.ubid, project: project(r) });
    };
    switch (metric) {
      case "identities":
        firsts((r) => CREATES.has(r.name), (r) => r.bound);
        break;
      case "claims":
        firsts((r) => r.name === "CounterfactualAgentRegistered", (r) => r.bound);
        break;
      case "references": {
        const created = new Set<string>();
        for (const r of this.rows) if (r.ubid !== null && CREATES.has(r.name)) created.add(r.ubid);
        firsts((r) => r.name === "Attested" && r.ubid !== null && !created.has(r.ubid), (r) => under(r.ubid));
        break;
      }
      case "registrations":
        for (const r of this.rows) if (r.name === "AgentBound" && joined(r)) out.push({ ts: r.ts, project: r.bound });
        break;
      case "attestations":
        for (const r of this.rows) if (r.name === "Attested" && joined(r)) out.push({ ts: r.ts, project: under(r.ubid), type: r.type });
        break;
      case "revocations":
        for (const r of this.rows) if (r.name === "AttestationRevoked" && joined(r)) out.push({ ts: r.ts, project: under(r.ubid) });
        break;
      case "attesters":
        for (const r of this.rows) if (r.name === "Attested" && joined(r)) out.push({ ts: r.ts, one: r.actor, project: under(r.ubid) });
        break;
      case "wallets":
        for (const r of this.rows) if (LINKS.has(r.name) && joined(r)) out.push({ ts: r.ts, project: r.bound });
        break;
      case "operatingWallets":
        firsts((r) => r.name === "CounterfactualAgentWalletSet", (r) => r.bound);
        break;
      case "verifiedWallets": {
        const at = this.verifiedAt();
        for (const r of this.rows) if (r.ubid !== null && at.get(r.ubid) === r.number && (r.name === "CounterfactualAgentWalletSet" || r.name === "WalletUBIDSet") && joined(r)) out.push({ ts: r.ts, one: r.ubid, project: r.bound });
        break;
      }
      case "active":
        for (const r of this.rows) if (joined(r)) out.push({ ts: r.ts, one: r.ubid, project: under(r.ubid) });
        break;
      case "projects":
        // One a project, at the block its first identity came to be - if that block has a row.
        for (const [bound, number] of this.firstBlock((r) => r.bound, (r) => CREATES.has(r.name))) if (this.timeOf.has(number)) out.push({ ts: this.timeOf.get(number)!, project: bound });
        break;
      case "users":
        for (const [, number] of this.firstBlock((r) => r.actor, () => true)) if (this.timeOf.has(number)) out.push({ ts: this.timeOf.get(number)!, project: undefined });
        break;
      case "activeUsers":
        for (const r of this.rows) if (r.actor !== null && joined(r)) out.push({ ts: r.ts, one: r.actor, project: r.bound });
        break;
    }
    // Only what has a time is ever counted, and in time order a window is a stretch of them.
    const timed = out.filter((i) => i.ts !== null).sort((x, y) => (x.ts as number) - (y.ts as number));
    this.counted.set(metric, timed);
    return timed;
  }

  /** Where a window starts and ends in a metric's rows, which are in time order. */
  private static range(items: Counted[], w: Window): [number, number] {
    const at = (t: number) => {
      let lo = 0;
      let hi = items.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if ((items[mid].ts as number) < t) lo = mid + 1;
        else hi = mid;
      }
      return lo;
    };
    return [at(w.from), at(w.to)];
  }

  count(metric: Metric, w: Window): number {
    const items = this.of(metric);
    const [from, to] = Facts.range(items, w);
    if (!DISTINCT.has(metric)) return to - from;
    const seen = new Set<string>();
    for (let i = from; i < to; i++) {
      const one = items[i].one;
      if (one !== null && one !== undefined) seen.add(one);
    }
    return seen.size;
  }

  /**
   * A metric per bucket in the window, and per key within it where `key` gives one. Buckets with
   * nothing are left out, as GROUP BY leaves them. `rows` counts rows whatever the metric counts
   * (the split by type does).
   */
  points(metric: Metric, bucket: Bucket, w: Window, key?: (i: Counted) => string | null | undefined, rows = false): Map<string, Point[]> {
    const items = this.of(metric);
    const [from, to] = Facts.range(items, w);
    const distinct = !rows && DISTINCT.has(metric);
    const groups = new Map<string, Map<string, { n: number; seen: Set<string> | null }>>();
    for (let n = from; n < to; n++) {
      const i = items[n];
      const k = key ? key(i) : "";
      if (k === null || k === undefined) continue;
      const t = bucketOf(i.ts as number, bucket);
      let byTime = groups.get(k);
      if (!byTime) groups.set(k, (byTime = new Map()));
      let cell = byTime.get(t);
      if (!cell) byTime.set(t, (cell = { n: 0, seen: distinct ? new Set() : null }));
      if (!cell.seen) cell.n++;
      else if (i.one !== null && i.one !== undefined) cell.seen.add(i.one);
    }
    // Rows are in time order, so each key's buckets were met in order.
    return new Map([...groups].map(([k, byTime]) => [k, [...byTime].map(([t, cell]) => ({ t, v: cell.seen ? cell.seen.size : cell.n }))]));
  }

  newProjects(w: Window): number {
    let n = 0;
    for (const c of this.projects().counts) if (c.first_seen !== null && c.first_seen >= w.from && c.first_seen < w.to) n++;
    return n;
  }

  span(): { first: number | null; last: number | null } {
    let first: number | null = null;
    let last: number | null = null;
    for (const r of this.rows) {
      if (r.ts === null) continue;
      if (first === null || r.ts < first) first = r.ts;
      if (last === null || r.ts > last) last = r.ts;
    }
    return { first, last };
  }

  unstamped(): number {
    const blocks = new Set<number>();
    for (const r of this.rows) if (r.block && r.ts === null) blocks.add(r.number);
    return blocks.size;
  }

  get events(): number {
    return this.rows.length;
  }

  /** `projectCountsSql`, from the facts. */
  projects(): ProjectCounts {
    if (this.made) return this.made;
    const min = (a: number | null, b: number | null) => (b === null ? a : a === null || b < a ? b : a);
    const max = (a: number | null, b: number | null) => (b === null ? a : a === null || b > a ? b : a);
    const created = new Map<string, { ubids: Set<string>; first: number | null; last: number | null }>();
    const registered = new Map<string, Set<string>>();
    const stated = new Map<string, { n: number; actors: Set<string> }>();
    const lastAny = new Map<string, number | null>();
    const verifiedAt = this.verifiedAt();
    const verified = new Map<string, Set<string>>();
    for (const r of this.rows) {
      const under = r.ubid === null ? undefined : this.boundOf.get(r.ubid);
      if (r.bound !== null && r.ubid !== null && (r.name === "CounterfactualAgentWalletSet" || r.name === "WalletUBIDSet") && verifiedAt.has(r.ubid)) {
        const set = verified.get(r.bound) ?? new Set<string>();
        set.add(r.ubid);
        verified.set(r.bound, set);
      }
      if (r.bound !== null && CREATES.has(r.name) && r.block) {
        const c = created.get(r.bound) ?? { ubids: new Set<string>(), first: null, last: null };
        if (r.ubid !== null) c.ubids.add(r.ubid);
        c.first = min(c.first, r.ts);
        c.last = max(c.last, r.ts);
        created.set(r.bound, c);
      }
      if (r.name === "AgentBound" && r.bound !== null) {
        const set = registered.get(r.bound) ?? new Set<string>();
        if (r.ubid !== null) set.add(r.ubid);
        registered.set(r.bound, set);
      }
      if (r.name === "Attested" && under !== undefined) {
        const s = stated.get(under) ?? { n: 0, actors: new Set<string>() };
        s.n++;
        if (r.actor !== null) s.actors.add(r.actor);
        stated.set(under, s);
      }
      const address = r.bound ?? under;
      if (address !== undefined && address !== null && r.block) lastAny.set(address, max(lastAny.get(address) ?? null, r.ts));
    }
    this.made = {
      // In address order, as GROUP BY gives them: the table's sort is stable, so ties come out the same either way.
      counts: [...created].sort(([a], [b]) => (a < b ? -1 : 1)).map(([address, c]) => ({ address: address as Address, identities: c.ubids.size, first_seen: c.first, last_event: c.last })),
      registered: new Map([...registered].map(([a, set]) => [a as Address, set.size])),
      statements: new Map([...stated].map(([a, s]) => [a as Address, { n: s.n, attesters: s.actors.size }])),
      verified: new Map([...verified].map(([a, set]) => [a as Address, set.size])),
      lastAny: lastAny as Map<Address, number | null>,
    };
    return this.made;
  }
}

function logCountsFacts(facts: Facts): LogCounts {
  return { count: (metric, w) => facts.count(metric, w), newProjects: (w) => facts.newProjects(w), span: facts.span(), unstamped: facts.unstamped(), events: facts.events };
}

/** `seriesSql`, from the facts. */
function seriesFacts(facts: Facts, metric: Metric, bucket: Bucket, window: Window, by?: { type: true } | { projects: Address[] }): { metric: Metric; bucket: Bucket; from: number; to: number; series: Series[] } {
  const out: Series[] = [{ key: "total", points: fill(facts.points(metric, bucket, window).get("") ?? [], bucket, window) }];
  if (by && "type" in by && metric === "attestations") {
    // By type it is always a count of rows; a type the adapter has no name for goes by its number. In type order, as the SQL gives them.
    // (A statement with no type would be a series called "null", first, as NULL sorts: SQL says so, so this does.)
    const order = (k: string) => (k === "null" ? -1 : Number(k));
    const byType = [...facts.points(metric, bucket, window, (i) => String(i.type ?? null), true)].sort((a, b) => order(a[0]) - order(b[0]));
    const named = new Map<string, Point[]>();
    // Two types can share a name only if the names table says so; then their points are one series, as groupBy makes them.
    for (const [type, pts] of byType) {
      const name = (type === "null" ? undefined : ATTESTATION_TYPE_NAMES[Number(type)]) ?? type;
      named.set(name, [...(named.get(name) ?? []), ...pts]);
    }
    for (const [name, pts] of named) out.push({ key: name, points: fill(pts, bucket, window) });
  } else if (by && "projects" in by && by.projects.length) {
    const wanted = new Set(by.projects.map((a) => a.toLowerCase()));
    const got = facts.points(metric, bucket, window, (i) => (i.project !== null && i.project !== undefined && wanted.has(i.project) ? i.project : null));
    for (const a of by.projects) out.push({ key: a.toLowerCase(), points: fill(got.get(a.toLowerCase()) ?? [], bucket, window) });
  }
  return { metric, bucket, from: window.from, to: window.to, series: out };
}
