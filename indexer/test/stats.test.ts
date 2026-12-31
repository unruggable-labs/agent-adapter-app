import { describe, expect, it } from "vitest";
import type { Address, Hex, PublicClient } from "viem";
import { EventLog, type StoredEvent } from "../src/eventlog.js";
import { ProjectionStore } from "../src/projection.js";
import { handleApi, statsKeeping, type ApiChain } from "../src/service.js";
import { BUCKETS, factsOf, fill, METRICS, overview, overviewSql, projects, projectsCsv, projectsSql, series, seriesSql, windowFrom } from "../src/stats.js";
import { AttestationType, computeAttestationId, computeUbid, Standard } from "../src/ubid.js";
import { ViewCache } from "../src/views.js";

const CHAIN = 31337n;
const ADAPTER = "0x9fe46736679d2d9a65f0992f2272de9f3c7fa6e0" as Address;
const PUNKS = "0xcf7ed3acca5a467e9e704c703e8d87f634fb0fc9" as Address;
const OTHER = "0x1111111111111111111111111111111111111111" as Address;
const ALICE = "0x70997970c51812dc3a010c7d01b50e0d17dc79c8" as Address;
const BOB = "0x3c44cdddb6a900fa2b585dd299e03d12fa4293bc" as Address;
const ZERO32 = `0x${"00".repeat(32)}` as Hex;
const DAY = 86400;
const T0 = Date.UTC(2026, 8, 1) / 1000; // 2026-09-01, a Tuesday
const h = (n: number) => `0x${n.toString(16).padStart(64, "0")}` as Hex;

/** A log and a store fed the same events: identities on a few days, one statement, one revocation. */
function world() {
  const log = new EventLog(":memory:", { chainId: CHAIN, adapter: ADAPTER, fromBlock: 1n });
  const store = new ProjectionStore(CHAIN, ADAPTER);
  const events: StoredEvent[] = [];
  let block = 0;
  const push = (day: number, eventName: string, args: Record<string, unknown>) => {
    block++;
    events.push({ blockNumber: BigInt(block), logIndex: 0, blockHash: h(block), blockTimestamp: T0 + day * DAY + 3600, eventName, args });
  };
  const claim = (day: number, bound: Address, tokenId: bigint, emitter: Address) =>
    push(day, "CounterfactualAgentRegistered", { ubid: computeUbid(CHAIN, ADAPTER, Standard.ERC721, bound, tokenId), boundAddress: bound, tokenId, standard: Standard.ERC721, emitter, agentURI: null, metadata: [] });
  claim(0, PUNKS, 1n, ALICE);
  claim(0, PUNKS, 2n, ALICE);
  claim(1, PUNKS, 3n, PUNKS);
  claim(3, OTHER, 1n, BOB);
  push(3, "AgentBound", { agentId: 7n, standard: Standard.ERC721, boundAddress: OTHER, tokenId: 1n, registeredBy: BOB });
  const u1 = computeUbid(CHAIN, ADAPTER, Standard.ERC721, PUNKS, 1n);
  const starBlock = block + 1;
  const starId = computeAttestationId(CHAIN, ADAPTER, BOB, u1, AttestationType.STAR, BigInt(starBlock), ZERO32, "0x01");
  push(4, "Attested", { attester: BOB, attestationType: AttestationType.STAR, ubid: u1, attestationId: starId, variant: ZERO32, data: "0x01" });
  const rateBlock = block + 1;
  const rateId = computeAttestationId(CHAIN, ADAPTER, ALICE, u1, AttestationType.RATING, BigInt(rateBlock), ZERO32, "0x50");
  push(4, "Attested", { attester: ALICE, attestationType: AttestationType.RATING, ubid: u1, attestationId: rateId, variant: ZERO32, data: "0x50" });
  push(8, "AttestationRevoked", { attestationId: starId, revoker: BOB });
  log.append(events, { number: BigInt(block), hash: h(block), timestamp: T0 + 8 * DAY + 3600 }); // the checkpoint is the last event's block
  for (const ev of events) store.apply(ev);
  const client = { readContract: async () => { throw new Error("no chain"); }, getCode: async () => "0x", getStorageAt: async () => undefined } as unknown as PublicClient;
  return { log, store, views: new ViewCache(store, client) };
}
const win = (fromDay: number, toDay: number) => ({ from: T0 + fromDay * DAY, to: T0 + toDay * DAY });

describe("stats", () => {
  it("keeps unresolved feedback references separate and excludes invalid counterfactual registrations", () => {
    const { log, store } = world();
    const unknown = h(999);
    const events: StoredEvent[] = [
      { blockNumber: 10n, logIndex: 0, blockHash: h(10), blockTimestamp: T0 + 9 * DAY + 100, eventName: "CounterfactualAgentRegistered", args: { ubid: h(888), boundAddress: PUNKS, tokenId: 999n, standard: Standard.ERC721, emitter: ALICE, metadata: [] } },
      ...[11, 12].map((block): StoredEvent => ({ blockNumber: BigInt(block), logIndex: 0, blockHash: h(block), blockTimestamp: T0 + 9 * DAY + block, eventName: "Attested", args: { ubid: unknown, attester: ALICE, attestationType: AttestationType.STAR, variant: ZERO32, data: "0x01", attestationId: computeAttestationId(CHAIN, ADAPTER, ALICE, unknown, AttestationType.STAR, BigInt(block), ZERO32, "0x01") } })),
    ];
    log.append(events, { number: 12n, hash: h(12) });
    events.forEach((event) => store.apply(event));
    const stats = overview(log.connection, store, win(0, 10));
    expect(stats.figures.claims.value).toBe(4);
    expect(stats.figures.identities.value).toBe(4);
    expect(stats.figures.references.value).toBe(1);
    expect(series(log.connection, "references", "day", win(9, 10)).series[0].points[0].v).toBe(1);
    expect(log.count()).toBe(11); // original rejected event is retained
    expect(store.dropped).toHaveLength(1);
  });

  it("counts identities per day, zero-filled, with claims and registrations apart", () => {
    const { log } = world();
    const s = series(log.connection, "identities", "day", win(0, 5));
    expect(s.series[0].points).toEqual([
      { t: "2026-09-01", v: 2 }, { t: "2026-09-02", v: 1 }, { t: "2026-09-03", v: 0 }, { t: "2026-09-04", v: 1 }, { t: "2026-09-05", v: 0 },
    ]);
    expect(series(log.connection, "registrations", "day", win(0, 5)).series[0].points.map((p) => p.v)).toEqual([0, 0, 0, 1, 0]);
    expect(series(log.connection, "claims", "day", win(0, 5)).series[0].points.map((p) => p.v)).toEqual([2, 1, 0, 1, 0]);
  });

  it("buckets by week and month, weeks starting Monday", () => {
    const { log } = world();
    const weeks = series(log.connection, "identities", "week", win(0, 14));
    expect(weeks.series[0].points.map((p) => [p.t, p.v])).toEqual([["2026-08-31", 4], ["2026-09-07", 0], ["2026-09-14", 0]]);
    const months = series(log.connection, "attestations", "month", win(0, 40));
    expect(months.series[0].points.map((p) => [p.t, p.v])).toEqual([["2026-09-01", 2], ["2026-10-01", 0]]);
  });

  it("splits attestations by type and identities by project", () => {
    const { log } = world();
    const byType = series(log.connection, "attestations", "day", win(4, 5), { type: true });
    expect(byType.series.map((s) => [s.key, s.points[0].v])).toEqual([["total", 2], ["STAR", 1], ["RATING", 1]]);
    const byProject = series(log.connection, "identities", "day", win(0, 4), { projects: [PUNKS, OTHER] });
    expect(byProject.series.map((s) => [s.key, s.points.map((p) => p.v)])).toEqual([
      ["total", [2, 1, 0, 1]], [PUNKS, [2, 1, 0, 0]], [OTHER, [0, 0, 0, 1]],
    ]);
    const statementsByProject = series(log.connection, "attestations", "day", win(4, 5), { projects: [PUNKS] });
    expect(statementsByProject.series[1]).toEqual({ key: PUNKS, points: [{ t: "2026-09-05", v: 2 }] });
  });

  it("the overview: this window, the one before, and the totals", () => {
    const { log, store } = world();
    const o = overview(log.connection, store, win(3, 6));
    expect(o.figures.identities).toEqual({ value: 1, prior: 3 });
    expect(o.figures.registrations).toEqual({ value: 1, prior: 0 });
    expect(o.figures.attestations).toEqual({ value: 2, prior: 0 });
    expect(o.figures.attesters).toEqual({ value: 2, prior: 0 });
    expect(o.figures.projects).toEqual({ value: 1, prior: 1 }); // OTHER is new in the window; PUNKS was new before it
    expect(o.totals).toMatchObject({ identities: 4, registered: 1, projects: 2, attestations: 2, events: 8, blocksWithoutTimestamp: 0 });
  });

  it("the facts in memory say what the SQL says, for every metric, bucket, window and split", () => {
    const { log, store, views } = world();
    const db = log.connection;
    // More of the awkward kinds: a statement about a UBID nothing created, a wallet link, a second
    // creating event in a UBID's first block, a project's later identity, an event with no UBID.
    const extra: StoredEvent[] = [];
    let block = 20;
    const push = (day: number, eventName: string, args: Record<string, unknown>, logIndex = 0) => {
      if (logIndex === 0) block++;
      extra.push({ blockNumber: BigInt(block), logIndex, blockHash: h(block), blockTimestamp: T0 + day * DAY + 7200, eventName, args });
    };
    const u = (bound: Address, tokenId: bigint) => computeUbid(CHAIN, ADAPTER, Standard.ERC721, bound, tokenId);
    const ghost = u(OTHER, 99n);
    push(9, "Attested", { attester: ALICE, attestationType: AttestationType.STAR, ubid: ghost, attestationId: h(901), variant: ZERO32, data: "0x01" });
    push(9, "Attested", { attester: BOB, attestationType: AttestationType.RATING, ubid: ghost, attestationId: h(902), variant: ZERO32, data: "0x50" }, 1);
    push(10, "CounterfactualAgentRegistered", { ubid: u(OTHER, 5n), boundAddress: OTHER, tokenId: 5n, standard: Standard.ERC721, emitter: ALICE, agentURI: null, metadata: [] });
    push(10, "CounterfactualAgentURISet", { ubid: u(OTHER, 5n), boundAddress: OTHER, tokenId: 5n, standard: Standard.ERC721, emitter: ALICE, agentURI: "ipfs://x" }, 1);
    push(12, "WalletUBIDSet", { account: BOB, setBy: BOB, ubid: u(PUNKS, 1n), standard: Standard.ERC721, boundAddress: PUNKS, tokenId: 1n });
    push(13, "CounterfactualAgentWalletSet", { ubid: u(PUNKS, 2n), boundAddress: PUNKS, tokenId: 2n, standard: Standard.ERC721, emitter: ALICE, newWallet: BOB });
    // Operating wallets: PUNKS#1 names Bob, who already pointed at it (verified when it names him);
    // OTHER#5 names Alice and she points back a day later (verified then); PUNKS#2 named Bob above
    // and somebody else points at it, which verifies nothing.
    push(14, "CounterfactualAgentWalletSet", { ubid: u(PUNKS, 1n), boundAddress: PUNKS, tokenId: 1n, standard: Standard.ERC721, emitter: ALICE, newWallet: BOB });
    push(15, "CounterfactualAgentWalletSet", { ubid: u(OTHER, 5n), boundAddress: OTHER, tokenId: 5n, standard: Standard.ERC721, emitter: ALICE, newWallet: ALICE });
    push(16, "WalletUBIDSet", { account: ALICE, setBy: ALICE, ubid: u(OTHER, 5n), standard: Standard.ERC721, boundAddress: OTHER, tokenId: 5n });
    // Both sides in one block, as the create page sends them: one profile verified, not two.
    push(16, "CounterfactualAgentWalletSet", { ubid: u(PUNKS, 3n), boundAddress: PUNKS, tokenId: 3n, standard: Standard.ERC721, emitter: ALICE, newWallet: OTHER });
    push(16, "WalletUBIDSet", { account: OTHER, setBy: OTHER, ubid: u(PUNKS, 3n), standard: Standard.ERC721, boundAddress: PUNKS, tokenId: 3n }, 1);
    push(17, "WalletUBIDSet", { account: PUNKS, setBy: PUNKS, ubid: u(PUNKS, 2n), standard: Standard.ERC721, boundAddress: PUNKS, tokenId: 2n });
    push(40, "Attested", { attester: BOB, attestationType: AttestationType.STAR, ubid: u(OTHER, 5n), attestationId: h(903), variant: ZERO32, data: "0x01" });
    log.append(extra, { number: BigInt(block), hash: h(block), timestamp: T0 + 40 * DAY + 7200 });
    for (const ev of extra) store.apply(ev);
    // A block still waiting for its time: its events are in no window, and it is counted as waiting.
    db.prepare("UPDATE blocks SET timestamp = NULL WHERE number = ?").run(block - 1);

    const facts = factsOf(db)!;
    const daily = (metric: "operatingWallets" | "verifiedWallets", split?: Address) =>
      series(db, metric, "day", win(13, 17), split ? { projects: [split] } : undefined).series[split ? 1 : 0].points.map((p) => p.v);
    expect(daily("operatingWallets")).toEqual([1, 1, 1, 1]);
    expect(daily("verifiedWallets")).toEqual([0, 1, 0, 2]);
    expect(daily("verifiedWallets", PUNKS)).toEqual([0, 1, 0, 1]);
    // And a project at a time, in the projects table: two of PUNKS's profiles, one of OTHER's.
    const rows = projects(db, store, views, { window: win(-5, 60), limit: 50, offset: 0 }).items;
    expect(Object.fromEntries(rows.map((r) => [r.address, r.verifiedWallets]))).toMatchObject({ [PUNKS]: 2, [OTHER]: 1 });
    expect(projects(db, store, views, { window: win(-5, 60), limit: 50, offset: 0, sort: "verifiedWallets" }).items[0].verifiedWallets).toBe(2);
    expect(facts.events).toBe((db.prepare("SELECT COUNT(*) AS n FROM events").get() as { n: number }).n);
    const windows = [win(0, 6), win(3, 4), win(-5, 60), win(9, 14), { from: T0 + 3601, to: T0 + 4 * DAY + 3600 }, win(100, 130)];
    const noSplit = new Set(["projects", "users"]); // the SQL has no project column for these two
    let asked = 0;
    for (const w of windows) {
      for (const metric of METRICS) {
        for (const bucket of BUCKETS) {
          expect(series(db, metric, bucket, w), `${metric} ${bucket}`).toEqual(seriesSql(db, metric, bucket, w));
          expect(series(db, metric, bucket, w, { type: true }), `${metric} ${bucket} by type`).toEqual(seriesSql(db, metric, bucket, w, { type: true }));
          if (!noSplit.has(metric)) expect(series(db, metric, bucket, w, { projects: [PUNKS, OTHER, ALICE] }), `${metric} ${bucket} by project`).toEqual(seriesSql(db, metric, bucket, w, { projects: [PUNKS, OTHER, ALICE] }));
          asked += 3;
        }
      }
      expect(overview(db, store, w)).toEqual(overviewSql(db, store, w));
      for (const q of [{}, { active: true }, { sort: "identities" as const, dir: "asc" as const }, { registration: "registered" as const }]) {
        expect(projects(db, store, views, { window: w, limit: 50, offset: 0, ...q })).toEqual(projectsSql(db, store, views, { window: w, limit: 50, offset: 0, ...q }));
      }
    }
    expect(asked).toBeGreaterThan(500);
    // The numbers aren't all nothing: the comparison compared something.
    expect(overview(db, store, win(-5, 60)).figures).toMatchObject({ identities: { value: 5 }, references: { value: 1 }, wallets: { value: 7 }, attestations: { value: 5 } });
    // A new event is a new log: the facts are read again.
    log.append([{ blockNumber: 500n, logIndex: 0, blockHash: h(500), blockTimestamp: T0 + 2 * DAY, eventName: "CounterfactualAgentRegistered", args: { ubid: u(OTHER, 6n), boundAddress: OTHER, tokenId: 6n, standard: Standard.ERC721, emitter: BOB, agentURI: null, metadata: [] } }], { number: 500n, hash: h(500), timestamp: T0 + 2 * DAY });
    expect(factsOf(db)).not.toBe(facts);
    expect(series(db, "identities", "day", win(0, 6))).toEqual(seriesSql(db, "identities", "day", win(0, 6)));
  });

  it("an overview before the first event asks nothing and says nothing", () => {
    const { log, store } = world();
    // "All" starts at the first event, so the window before it is always empty.
    const first = T0 + 3600;
    const o = overview(log.connection, store, { from: first, to: first + 30 * DAY });
    expect(o.figures.identities).toEqual({ value: 4, prior: 0 });
    expect(o.figures.attestations).toEqual({ value: 2, prior: 0 });
    expect(o.figures.projects).toEqual({ value: 2, prior: 0 });
    expect(overview(log.connection, store, { from: first - 9 * DAY, to: first }).figures.identities).toEqual({ value: 0, prior: 0 });
  });

  it("the API keeps a stats answer until the log changes, and a server hands out the old one while it makes the new", async () => {
    const { log, store, views } = world();
    const chain = { slug: "local", store, views, db: log.connection, status: () => ({}) } as unknown as ApiChain;
    const path = `stats/series?metric=identities&bucket=day&from=${T0}&to=${T0 + 10 * DAY}`;
    const total = async () => (JSON.parse((await handleApi([chain], path)).body) as { series: { points: { v: number }[] }[] }).series[0].points.reduce((n, p) => n + p.v, 0);
    const another = (block: number, tokenId: bigint) => {
      const ev: StoredEvent = { blockNumber: BigInt(block), logIndex: 0, blockHash: h(block), blockTimestamp: T0 + 5 * DAY, eventName: "CounterfactualAgentRegistered",
        args: { ubid: computeUbid(CHAIN, ADAPTER, Standard.ERC721, OTHER, tokenId), boundAddress: OTHER, tokenId, standard: Standard.ERC721, emitter: BOB, agentURI: null, metadata: [] } };
      log.append([ev], { number: BigInt(block), hash: h(block), timestamp: T0 + 5 * DAY });
    };
    expect(await total()).toBe(4);
    // The page's one request is the same answers as the nine it stands for.
    const q = `from=${T0}&to=${T0 + 10 * DAY}`;
    const ask = async (p: string) => JSON.parse((await handleApi([chain], p)).body);
    const whole = await ask(`stats/page?bucket=week&${q}`);
    for (const metric of ["claims", "registrations", "identities", "projects", "users", "activeUsers"]) expect(whole.series[metric], metric).toEqual(await ask(`stats/series?metric=${metric}&bucket=week&${q}`));
    expect(whole.series.attestations).toEqual(await ask(`stats/series?metric=attestations&bucket=week&by=type&${q}`));
    expect(whole.projects).toEqual(await ask(`stats/projects?limit=500&${q}`));
    expect(whole.overview.figures).toEqual((await ask(`stats/overview?${q}`)).figures);
    expect((await handleApi([chain], `stats/page?bucket=year&${q}`)).status).toBe(400);
    another(100, 50n);
    // A new event: asked again, the count is the new one.
    expect(await total()).toBe(5);
    // A running server: the old answer once more, and the new one is there straight after.
    statsKeeping.staleMs = 60_000;
    try {
      another(101, 51n);
      expect(await total()).toBe(5);
      await new Promise((r) => setImmediate(r));
      expect(await total()).toBe(6);
      // CSV is made each time.
      expect((await handleApi([chain], `stats/projects?format=csv&from=${T0}&to=${T0 + 10 * DAY}`)).type).toContain("text/csv");
    } finally {
      statsKeeping.staleMs = 0;
    }
  });

  it("the projects table: counts from the log, reputation from the store, filters, sort, csv", () => {
    const { log, store, views } = world();
    const all = projects(log.connection, store, views, { window: win(0, 10), limit: 10, offset: 0 });
    expect(all.total).toBe(2);
    const punks = all.items.find((r) => r.address === PUNKS)!;
    expect(punks).toMatchObject({ identities: 3, registered: 0, attestations: 2, attesters: 2, ratings: 1, ratingAverage: 80, stars: 0, standards: ["ERC721"] }); // the star was revoked
    expect(punks.firstSeen).toBe(T0 + 3600);
    expect(punks.lastEvent).toBe(T0 + 8 * DAY + 3600); // the revocation touched it last
    const other = all.items.find((r) => r.address === OTHER)!;
    expect(other).toMatchObject({ identities: 1, registered: 1, attestations: 0 });
    expect(projects(log.connection, store, views, { window: win(0, 10), registration: "registered", limit: 10, offset: 0 }).items.map((r) => r.address)).toEqual([OTHER]);
    expect(projects(log.connection, store, views, { window: win(5, 10), active: true, limit: 10, offset: 0 }).items.map((r) => r.address)).toEqual([PUNKS]);
    expect(projects(log.connection, store, views, { window: win(0, 10), sort: "identities", dir: "desc", limit: 1, offset: 0 }).items[0].address).toBe(PUNKS);
    // OTHER has no rating: it goes last whichever way the column runs, not first as "the highest".
    for (const dir of ["asc", "desc"] as const)
      expect(projects(log.connection, store, views, { window: win(0, 10), sort: "ratingAverage", dir, limit: 10, offset: 0 }).items.map((r) => r.address)).toEqual([PUNKS, OTHER]);
    const csv = projectsCsv(all.items);
    expect(csv.split("\n")[0]).toBe("address,name,standards,identities,registered,attestations,attesters,ratingAverage,ratings,stars,firstSeen,lastEvent,trustVerdict,website,verifiedWallets");
    expect(csv).toContain(`${PUNKS},,ERC721,3,0,2,2,80,1,0,`);
  });

  it("fills buckets and parses windows", () => {
    expect(fill([], "day", win(0, 3)).map((p) => p.t)).toEqual(["2026-09-01", "2026-09-02", "2026-09-03"]);
    expect(windowFrom(new URLSearchParams(""), 1000 * DAY)).toEqual({ from: 970 * DAY, to: 1000 * DAY });
    expect(windowFrom(new URLSearchParams("from=1700000000&to=1700086400"))).toEqual({ from: 1700000000, to: 1700086400 });
    // A window is kept to years: a series makes a point per bucket, so one to the year 250000 filled the heap.
    const now = 1_800_000_000;
    expect(windowFrom(new URLSearchParams("from=1&to=8000000000000"), now)).toEqual({ from: 1_420_070_400, to: now + DAY });
    expect(windowFrom(new URLSearchParams("from=abc&to=-5"), now)).toEqual({ from: now - 30 * DAY, to: now });
    expect(fill([], "day", { from: 1, to: 8_000_000_000 }).length).toBe(7_500);
  });
  it("counts new projects, new wallets and active wallets by the day", () => {
    const { log } = world();
    const days = (metric: "projects" | "users" | "activeUsers") =>
      Object.fromEntries(series(log.connection, metric, "day", win(0, 10)).series[0].points.filter((p) => p.v > 0).map((p) => [(Date.parse(`${p.t}T00:00:00Z`) / 1000 - T0) / DAY, p.v]));
    // PUNKS has its first agent on day 0, OTHER on day 3. Two more PUNKS agents are no new project.
    expect(days("projects")).toEqual({ 0: 1, 3: 1 });
    // A wallet is new the day it first does anything: Alice registers on day 0, the collection itself on day 1, Bob on day 3.
    expect(days("users")).toEqual({ 0: 1, 1: 1, 3: 1 });
    // And active every day it does something: Bob and Alice both leave a statement on day 4, Bob takes his back on day 8.
    expect(days("activeUsers")).toEqual({ 0: 1, 1: 1, 3: 1, 4: 2, 8: 1 });
    // Over the whole window the new ones add up to everyone and everything there is.
    const total = (metric: "projects" | "users") => series(log.connection, metric, "day", win(0, 10)).series[0].points.reduce((n, p) => n + p.v, 0);
    expect(total("projects")).toBe(2);
    expect(total("users")).toBe(3);
    // A window that starts later has only what was new in it.
    expect(series(log.connection, "users", "day", win(2, 10)).series[0].points.reduce((n, p) => n + p.v, 0)).toBe(1);
  });
});
