import type { AddressInfo } from "node:net";
import { afterAll, describe, expect, it, vi } from "vitest";
import type { Address, Hex, PublicClient } from "viem";
import { ProjectionStore, type LogEvent, type OrderKey } from "../src/projection.js";
import { addressView, attestationView, collectionView, listAttestations, listCollections, listIdentities, search, type ChainScope } from "../src/queries.js";
import { ChainRuntime } from "../src/runtime.js";
import { startServer } from "../src/server.js";
import { handleApi, type ApiChain } from "../src/service.js";
import { AttestationType, computeAttestationId, computeUbid, Standard } from "../src/ubid.js";
import { ViewCache } from "../src/views.js";

const ADAPTER = "0x000000009d62675362a58911e3f32FEcf46F5E18" as Address;
const PUNKS = "0xcf7ed3acca5a467e9e704c703e8d87f634fb0fc9" as Address;
const ALICE = "0x70997970c51812dc3a010c7d01b50e0d17dc79c8" as Address;
const BOB = "0x3c44cdddb6a900fa2b585dd299e03d12fa4293bc" as Address;
const ZERO32 = `0x${"00".repeat(32)}` as Hex;

const quiet = { readContract: async () => { throw new Error("no chain in this test"); } } as unknown as PublicClient;

/**
 * A chain whose blocks were made at `secondsPerBlock` from `genesis`: the same token on two chains
 * is two records, and block 5 on a fast chain can be newer than block 50 on a slow one.
 */
function chain(slug: string, chainId: bigint, genesis: number, secondsPerBlock: number) {
  const store = new ProjectionStore(chainId, ADAPTER);
  const ubid = (t: bigint, std = Standard.ERC721, bound = PUNKS) => computeUbid(chainId, ADAPTER, std, bound, t);
  const register = (block: number, tokenId: bigint, emitter = ALICE, std = Standard.ERC721, bound = PUNKS) =>
    store.apply({ blockNumber: BigInt(block), logIndex: 0, eventName: "CounterfactualAgentRegistered", args: { ubid: ubid(tokenId, std, bound), boundAddress: bound, tokenId, standard: std, emitter, agentURI: null, metadata: [] } } as LogEvent);
  const star = (block: number, attester: Address, target: Hex) => {
    const attestationId = computeAttestationId(chainId, ADAPTER, attester, target, AttestationType.STAR, BigInt(block), ZERO32, "0x01");
    store.apply({ blockNumber: BigInt(block), logIndex: 1, eventName: "Attested", args: { attester, attestationType: AttestationType.STAR, ubid: target, attestationId, variant: ZERO32, data: "0x01" } } as LogEvent);
    return attestationId;
  };
  const views = new ViewCache(store, quiet);
  const scope: ApiChain = {
    slug,
    label: slug,
    chainId,
    adapter: ADAPTER,
    store,
    views,
    timeOf: (o: OrderKey) => genesis + Number(o.blockNumber) * secondsPerBlock,
    status: () => ({ state: "live", syncedTo: "0", head: "0", lastSyncAt: 0, error: null }),
  };
  return { scope, store, ubid, register, star };
}

const p = (o: Record<string, string>) => new URLSearchParams(o);

describe("several chains", () => {
  // Slow chain: 12 s blocks from t=1000. Fast chain: 1 s blocks from t=1000.
  const slow = chain("slow", 1n, 1000, 12);
  const fast = chain("fast", 8453n, 1000, 1);
  slow.register(10, 7n); // t = 1120
  fast.register(50, 7n); // t = 1050 - same token, another chain, another record
  fast.register(200, 8n); // t = 1200
  slow.register(20, 0n, BOB, Standard.ACCOUNT, BOB); // t = 1240, BOB as an agent on the slow chain (accounts are token 0)
  const starSlow = slow.star(30, BOB, slow.ubid(7n)); // t = 1360
  const starFast = fast.star(300, BOB, fast.ubid(8n)); // t = 1300
  const chains: ChainScope[] = [slow.scope, fast.scope];

  it("lists newest first by block time across chains, and each row says its chain", () => {
    const page = listIdentities(chains, p({ limit: "10" }));
    expect(page.total).toBe(4);
    expect(page.items.map((i) => [i.chain, i.tokenId])).toEqual([
      ["slow", 0n],
      ["fast", 8n],
      ["slow", 7n],
      ["fast", 7n],
    ]);
    expect(listIdentities(chains, p({ limit: "1", offset: "2" })).items[0].ubid).toBe(slow.ubid(7n));
  });

  it("filters by how an identity exists", () => {
    // Every record here is a counterfactual claim; none has an ERC-8004 agent minted.
    expect(listIdentities(chains, p({ registration: "counterfactual" })).total).toBe(4);
    expect(listIdentities(chains, p({ registration: "registered" })).total).toBe(0);
    expect(listIdentities(chains, p({ registration: "registered,counterfactual", standard: "ACCOUNT" })).total).toBe(1);
  });

  it("keeps a chain's own order even where block times are missing", () => {
    const blind = { ...slow.scope, timeOf: () => null };
    expect(listIdentities([blind], p({ limit: "10" })).items.map((i) => i.tokenId)).toEqual([0n, 7n]);
  });

  it("finds a statement by id on whichever chain has it, and lists statements by time", () => {
    expect(attestationView(chains, starFast)?.chain).toBe("fast");
    expect(attestationView(chains, starSlow)?.target?.chain).toBe("slow");
    expect(listAttestations(chains, p({ limit: "10" })).items.map((a) => a.chain)).toEqual(["slow", "fast"]);
  });

  it("gathers an address from every chain", () => {
    const bob = addressView(chains, BOB);
    expect(bob.chains).toEqual(["slow", "fast"]);
    expect(bob.self?.chain).toBe("slow");
    expect(bob.statements.map((s) => s.chain)).toEqual(["slow", "fast"]);
    expect(bob.byChain.map((b) => [b.chain, !!b.self])).toEqual([
      ["slow", true],
      ["fast", false],
    ]);
  });

  it("lists collections per chain, the most identities first, without account bindings", () => {
    const page = listCollections(chains, p({ limit: "10" }));
    // PUNKS on each chain is its own collection; BOB's ACCOUNT record is no collection.
    expect(page.total).toBe(2);
    expect(page.items.map((r) => [r.chain, r.identities])).toEqual([
      ["fast", 2],
      ["slow", 1],
    ]);
    expect(page.items[0]).toMatchObject({ address: PUNKS, standardName: "ERC721", registered: 0 });
    // Newest first: the slow chain's token (t = 1120) is older than the fast chain's newest (t = 1200).
    expect(listCollections(chains, p({ sort: "newest" })).items.map((r) => r.chain)).toEqual(["fast", "slow"]);
    expect(listCollections(chains, p({ q: "0xcf7e" })).total).toBe(2);
    expect(listCollections(chains, p({ q: "nothing like it" })).total).toBe(0);
    expect(collectionView(chains, PUNKS.toUpperCase().replace("0X", "0x")).map((r) => r.chain)).toEqual(["slow", "fast"]);
    expect(collectionView(chains, BOB)).toEqual([]);
  });

  it("the collection API: a page, one collection, 404 for a contract nothing is bound to", async () => {
    const list = JSON.parse((await handleApi(chains as ApiChain[], "collections?limit=5")).body);
    expect(list.total).toBe(2);
    const one = await handleApi(chains as ApiChain[], `collection/${PUNKS}?chain=fast`);
    expect(JSON.parse(one.body).collections.map((r: { chain: string }) => r.chain)).toEqual(["fast"]);
    expect((await handleApi(chains as ApiChain[], `collection/${BOB}`)).status).toBe(404);
    expect((await handleApi(chains as ApiChain[], "collection/nope")).status).toBe(400);
  });

  it("searches every chain, an address once", () => {
    const hits = search(chains, BOB);
    expect(hits.filter((h) => h.kind === "address")).toHaveLength(1);
    const ids = search(chains, slow.ubid(7n).slice(0, 14));
    expect(ids.map((h) => (h.kind === "identity" ? h.identity.chain : h.kind))).toEqual(["slow"]);
  });

  it("the API: totals with each chain under them, ?chain= to narrow, stats per chain", async () => {
    const api = async (path: string) => JSON.parse((await handleApi([slow.scope, fast.scope], path)).body);
    const o = await api("overview");
    expect([o.identities, o.attestations, o.adapter, o.chainId]).toEqual([4, 2, null, null]);
    expect(o.chains.map((c: { chain: string; identities: number; state: string }) => [c.chain, c.identities, c.state])).toEqual([
      ["slow", 2, "live"],
      ["fast", 2, "live"],
    ]);
    const one = await api("overview?chain=fast");
    expect([one.identities, one.chainId, one.adapter]).toEqual([2, "8453", ADAPTER]);
    // Every list is a page, a bare one included.
    expect((await api("identities?chain=fast")).total).toBe(2);
    expect((await api("identities")).items).toHaveLength(4);
    expect((await api("attestations")).limit).toBe(25);
    expect((await api(`identity/${fast.ubid(7n)}`)).chain).toBe("fast");
    expect((await handleApi([slow.scope, fast.scope], "stats/overview")).status).toBe(400);
    expect((await handleApi([slow.scope, fast.scope], "overview?chain=nope")).status).toBe(400);
  });
});

describe("one process, several sites", () => {
  const servers: { close: () => void }[] = [];
  afterAll(() => servers.forEach((s) => s.close()));

  it("regenerates a social card immediately when its SVG avatar changes", async () => {
    const c = chain("mainnet", 1n, 1000, 1);
    c.register(1, 1n);
    const runtime = new ChainRuntime({ slug: "mainnet", label: "Ethereum", store: c.store, client: quiet, adapter: ADAPTER });
    const view = runtime.views.view.bind(runtime.views);
    let color = "red";
    runtime.views.view = (id) => ({ ...view(id), image: `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"><rect width="40" height="40" fill="${color}"/></svg>`)}` });
    const server = startServer([runtime], 0);
    servers.push(server);
    await new Promise((r) => server.once("listening", r));
    const port = (server.address() as AddressInfo).port;
    const url = `http://127.0.0.1:${port}/og/identity/${c.ubid(1n)}.png`;
    const first = await fetch(url);
    expect(first.status, await first.clone().text()).toBe(200);
    expect(first.headers.get("cache-control")).toBe("no-cache");
    const red = Buffer.from(await first.arrayBuffer());
    color = "blue";
    const second = await fetch(url);
    expect(second.status).toBe(200);
    const blue = Buffer.from(await second.arrayBuffer());
    expect(blue.equals(red)).toBe(false);
    const unchanged = await fetch(url);
    expect(Buffer.from(await unchanged.arrayBuffer()).equals(blue)).toBe(true);
  }, 15_000);

  it("says whether it is up: 200, or 503 - with the reasons for the box itself - and a request that throws is a 500, not the end of the server", async () => {
    const c = chain("mainnet", 1n, 1000, 1);
    c.register(1, 1n);
    const runtime = new ChainRuntime({ slug: "mainnet", label: "Ethereum", store: c.store, client: quiet, adapter: ADAPTER });
    const well = startServer([runtime], 0);
    servers.push(well);
    await new Promise((r) => well.once("listening", r));
    const at = (s: typeof well) => `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
    const ok = await fetch(`${at(well)}/api/ready`);
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ ready: true, problems: [], chains: [{ chain: "mainnet", state: "live" }] });

    // A chain that could not start is named, and the rest still serve.
    const unwell = startServer([runtime], 0, { failed: [{ slug: "base", error: "database is locked" }] });
    servers.push(unwell);
    await new Promise((r) => unwell.once("listening", r));
    const bad = await fetch(`${at(unwell)}/api/ready`);
    expect(bad.status).toBe(503);
    expect((await bad.json()).problems).toEqual([{ chain: "base", problem: "could not start: database is locked" }]);
    // Anyone else is told yes or no, and nothing about why.
    const outside = await fetch(`${at(unwell)}/api/ready`, { headers: { "x-forwarded-for": "203.0.113.9" } });
    expect(outside.status).toBe(503);
    expect(await outside.json()).toEqual({ ready: false });
    expect((await fetch(`${at(unwell)}/api/overview`)).status).toBe(200);

    // Something throws before the route's own try (here, the status a chain reports): that request is a 500.
    const status = runtime.status.bind(runtime);
    runtime.status = () => { throw new Error("boom"); };
    expect((await fetch(`${at(well)}/api/ready`)).status).toBe(500);
    runtime.status = status;
    expect((await fetch(`${at(well)}/api/ready`)).status).toBe(200);
    expect((await fetch(`${at(well)}//`)).status).toBe(400);
  });

  it("splits the sitemap into an index of files, and answers a viewer and a history limit", async () => {
    const c = chain("mainnet", 1n, 1000, 1);
    c.register(1, 1n);
    c.register(2, 2n);
    const runtime = new ChainRuntime({ slug: "mainnet", label: "Ethereum", store: c.store, client: quiet, adapter: ADAPTER });
    const server = startServer([runtime], 0);
    servers.push(server);
    await new Promise((r) => server.once("listening", r));
    const at = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const index = await (await fetch(`${at}/sitemap.xml`)).text();
    expect(index).toContain("<sitemapindex");
    expect(index).toContain("/sitemap-1.xml</loc>");
    const first = await (await fetch(`${at}/sitemap-1.xml`)).text();
    expect(first).toContain(`/identity/${c.ubid(1n)}</loc>`);
    expect(first).toContain(`/identity/${c.ubid(2n)}</loc>`);
    expect((await fetch(`${at}/sitemap-2.xml`)).status).toBe(404);

    const viewed = await (await fetch(`${at}/api/identity/${c.ubid(1n)}?viewer=${ALICE}`)).json();
    expect(viewed.reputation.viewer).toEqual({ address: ALICE, starred: false, rating: null, confirmed: false });
    expect(viewed.reputation).toMatchObject({ ratingCount: 0, reviewCount: 0, interactionCount: 0 });
    expect((await fetch(`${at}/api/identity/${c.ubid(1n)}?viewer=nope`)).status).toBe(400);
    const trail = await (await fetch(`${at}/api/history/${c.ubid(1n)}?limit=1`)).json();
    expect(trail).toHaveLength(1);
  });

  it("a chain's own hostname sees that chain alone; any other host sees them all", async () => {
    const a = chain("robinhood", 4663n, 1000, 1);
    const b = chain("base", 8453n, 1000, 2);
    a.register(1, 1n);
    b.register(1, 1n);
    b.register(2, 2n);
    const runtime = (c: ReturnType<typeof chain>, host: string) =>
      new ChainRuntime({ slug: c.scope.slug, label: c.scope.label, host, store: c.store, client: quiet, adapter: ADAPTER });
    const server = startServer([runtime(a, "robinhood.adapterscan.com"), runtime(b, "base.adapterscan.com")], 0);
    servers.push(server);
    await new Promise((r) => server.once("listening", r));
    const port = (server.address() as AddressInfo).port;
    const count = async (host: string) => (await (await fetch(`http://127.0.0.1:${port}/api/overview`, { headers: { "x-forwarded-host": host } })).json()).identities;
    expect(await count("adapterscan.com")).toBe(3);
    expect(await count("robinhood.adapterscan.com")).toBe(1);
    expect(await count("base.adapterscan.com")).toBe(2);
  });
});

describe("a chain fails on its own", () => {
  it("serves stored identities and paused status without starting any RPC work in offline mode", async () => {
    const c = chain("base", 8453n, 1000, 2);
    c.register(1, 1n);
    const rpc = vi.fn().mockRejectedValue(new Error("must never be called"));
    const client = { request: rpc, readContract: rpc, getCode: rpc, getStorageAt: rpc } as unknown as PublicClient;
    const runtime = new ChainRuntime({ slug: "base", label: "Base", store: c.store, client, adapter: ADAPTER, offline: true });
    runtime.start();
    try {
      const profile = await handleApi([runtime], `identity/${c.ubid(1n)}`);
      expect(profile.status).toBe(200);
      expect(JSON.parse(profile.body).ubid).toBe(c.ubid(1n));
      const overview = JSON.parse((await handleApi([runtime], "overview")).body);
      expect(overview.chains[0].state).toBe("paused");
      expect(rpc).not.toHaveBeenCalled();
    } finally { runtime.stop(); }
  });

  function fakeIngester(script: (() => Promise<number>)[]) {
    let n = 0;
    const ing = {
      next: 101n,
      replays: 0,
      sync: async (onProgress?: (from: bigint, to: bigint, head: bigint) => void) => {
        onProgress?.(100n, 100n, 100n);
        return script[Math.min(n++, script.length - 1)]();
      },
      replay: () => {
        ing.replays++;
        return 0;
      },
      backfillTimestamps: async () => 0,
    };
    return ing;
  }

  it("runs ingestion at one-minute intervals without starting enrichment or maintenance", async () => {
    const c = chain("base", 8453n, 1000, 2);
    c.register(1, 1n);
    const rpc = vi.fn().mockRejectedValue(new Error("enrichment must stay off"));
    const ing = fakeIngester([async () => { c.register(2, 2n); return 1; }]);
    const backfill = vi.spyOn(ing, "backfillTimestamps");
    const beforeSync = vi.fn().mockResolvedValue(undefined);
    const runtime = new ChainRuntime({ slug: "base", label: "Base", store: c.store, client: { readContract: rpc, getCode: rpc, getStorageAt: rpc } as unknown as PublicClient, adapter: ADAPTER, ingester: ing as never, beforeSync });
    const worker = vi.spyOn(runtime.views, "start");
    const watcher = vi.spyOn(runtime.watcher!, "scan");
    expect(runtime.pollMs).toBe(60_000);
    runtime.start();
    try {
      for (let i = 0; i < 100 && runtime.status().state !== "live"; i++) await new Promise((resolve) => setTimeout(resolve, 5));
      expect(runtime.status().state).toBe("live");
      expect(runtime.store.identities.size).toBe(2);
      expect(beforeSync).toHaveBeenCalledTimes(1);
      expect(worker).not.toHaveBeenCalled();
      expect(watcher).not.toHaveBeenCalled();
      expect(backfill).not.toHaveBeenCalled();
      expect(rpc).not.toHaveBeenCalled();
    } finally { runtime.stop(); }
  });

  it("retries a failed first sync, then goes live", async () => {
    const ing = fakeIngester([async () => Promise.reject(new Error("503 from the RPC")), async () => 3]);
    const store = new ProjectionStore(1n, ADAPTER);
    const r = new ChainRuntime({ slug: "x", label: "X", store, client: quiet, adapter: ADAPTER, ingester: ing as never, pollMs: 60_000, watchMs: 60_000 });
    expect(r.status().state).toBe("syncing");
    r.start();
    for (let i = 0; i < 400 && r.status().state !== "live"; i++) await new Promise((res) => setTimeout(res, 10));
    expect(r.status().state).toBe("live");
    expect(r.status().error).toBeNull();
    r.stop();
  });

  it("a backfill the RPC returned short re-indexes that chain in place, without exiting", async () => {
    const ing = fakeIngester([async () => 1]);
    let recounts = 0;
    const client = {
      ...quiet,
      // The recount: more events than the log on the first try (the RPC dropped one), equal after.
      getLogs: async () => (recounts++ === 0 ? [{}, {}] : [{}]),
    } as unknown as PublicClient;
    const log = { count: () => 1, reset: () => {}, connection: null, blockTimestamp: () => null };
    const store = new ProjectionStore(1n, ADAPTER);
    const r = new ChainRuntime({ slug: "y", label: "Y", store, client, adapter: ADAPTER, ingester: ing as never, log: log as never, pollMs: 60_000, watchMs: 60_000, verifyFrom: 1n });
    r.start();
    for (let i = 0; i < 200 && r.status().state !== "live"; i++) await new Promise((res) => setTimeout(res, 10));
    expect(r.status().state).toBe("live");
    expect(ing.replays).toBe(1); // folded again from an empty log
    expect(recounts).toBe(2);
    r.stop();
  });
});

describe("plain pages, for a fetch that runs no JavaScript", async () => {
  const { llmsTxt, plainBody, withBody } = await import("../src/plain.js");
  const a = chain("robinhood", 4663n, 1000, 1);
  const b = chain("base", 8453n, 1000, 1);
  a.register(10, 7n);
  a.star(20, BOB, a.ubid(7n));
  const scope = [a.scope, b.scope];

  it("says what an identity is, with its chain, and links its JSON", () => {
    const body = plainBody(scope, `/identity/${a.ubid(7n)}`)!;
    // The same profile opened on its history: /identity/<ubid>/history says the same, and nothing else does.
    expect(plainBody(scope, `/identity/${a.ubid(7n)}/history`)).toBe(body);
    expect(plainBody(scope, `/identity/${a.ubid(7n)}/other`)).toBeNull();
    expect(body).toContain('class="plain-page"');
    expect(body).toContain("on robinhood");
    expect(body).toContain("1 star");
    expect(body).toContain(`/api/identity/${a.ubid(7n)}`);
    expect(withBody('<div id="root"></div>', body)).toContain(`<div id="root">${body}</div>`);
  });

  it("has nothing to add for an unknown identity or path", () => {
    expect(plainBody(scope, `/identity/${b.ubid(9n)}`)).toBeNull();
    expect(plainBody(scope, "/create")).toBeNull();
    expect(withBody('<div id="root"></div>', null)).toBe('<div id="root"></div>');
  });

  it("lists every chain and the API in llms.txt", () => {
    const txt = llmsTxt("https://adapterscan.com", scope);
    expect(txt).toMatch(/^# Adapterscan\n\n> /);
    expect(txt).toContain("`robinhood`, chain id 4663");
    expect(txt).toContain("`base`, chain id 8453");
    expect(txt).toContain("GET https://adapterscan.com/api/wallet/<address>");
  });
});
