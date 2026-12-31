import { describe, expect, it, vi } from "vitest";
import { ContractFunctionRevertedError, ContractFunctionZeroDataError, HttpRequestError, type Address, type Hex, type PublicClient } from "viem";
import { ProjectionStore, type IdentityState, type LogEvent } from "../src/projection.js";
import { AdvisoryStore } from "../src/advisories.js";
import { EventLog } from "../src/eventlog.js";
import { AttestationType, computeAttestationId, computeUbid, Standard } from "../src/ubid.js";
import { referencesIn, ViewCache } from "../src/views.js";
import { cardKey } from "../src/images.js";

const CHAIN = 31337n;
const ADAPTER = "0x9fe46736679d2d9a65f0992f2272de9f3c7fa6e0" as Address;
const PUNKS = "0xcf7ed3acca5a467e9e704c703e8d87f634fb0fc9" as Address;
const ALICE = "0x70997970c51812dc3a010c7d01b50e0d17dc79c8" as Address;
const UBID7 = computeUbid(CHAIN, ADAPTER, Standard.ERC721, PUNKS, 7n);

function registered(block: number, tokenId = 7n): LogEvent {
  return {
    blockNumber: BigInt(block),
    logIndex: 0,
    eventName: "CounterfactualAgentRegistered",
    args: { ubid: computeUbid(CHAIN, ADAPTER, Standard.ERC721, PUNKS, tokenId), boundAddress: PUNKS, tokenId, standard: Standard.ERC721, emitter: ALICE, agentURI: null, metadata: [] },
  };
}

/** A chain that answers ownerOf and name, counting the calls, so the test can see when the chain was read.
 *  With `multicall3`, it also answers Multicall3 batches, the way a chain that has one does. */
function fakeChain(multicall3 = false) {
  const calls: string[] = [];
  const client = {
    chain: multicall3 ? { contracts: { multicall3: { address: "0xcA11bde05977b3631167028862bE2a173976CA11" } } } : undefined,
    multicall: async ({ contracts }: { contracts: { functionName: string; args?: unknown[] }[] }) => {
      calls.push(`multicall ${contracts.map((c) => `${c.functionName} ${c.args?.[0] ?? ""}`.trim()).join(",")}`);
      return contracts.map((c) => (c.functionName === "ownerOf" ? { status: "success", result: ALICE } : { status: "failure", error: new Error("revert") }));
    },
    readContract: async ({ functionName, args }: { functionName: string; args?: unknown[] }) => {
      calls.push(functionName === "ownerOf" ? `ownerOf ${args?.[0]}` : functionName);
      if (functionName === "ownerOf") return ALICE;
      if (functionName === "name") return "DemoPunks";
      if (functionName === "contractURI") return "data:application/json;base64," + Buffer.from(JSON.stringify({ name: "DemoPunks", description: "Ten punks.", image: "ipfs://bafyimg", external_link: "https://punks.example" })).toString("base64");
      throw new ContractFunctionRevertedError({ abi: [], functionName });
    },
    getCode: async () => "0x",
    getStorageAt: async () => undefined,
  } as unknown as PublicClient;
  return { client, calls };
}

describe("identity views", () => {
  it("event-only mode sweeps nothing, but a view of a record with no card yet reads that one card", async () => {
    const store = new ProjectionStore(CHAIN, ADAPTER);
    for (let token = 1; token <= 25_000; token++) store.apply(registered(token, BigInt(token)));
    const { client, calls } = fakeChain();
    const views = new ViewCache(store, client, { eventOnly: true, batch: 1, concurrency: 1, tickMs: 5, gapMs: 0, staleMs: 0 });
    views.start();
    try {
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(calls).toEqual([]); // 25,000 unread records and the worker reads none of them
      const viewed = [...store.identities.values()][0];
      views.requestCardRefresh(viewed);
      expect(views.view(viewed).cardStatus).toBe("updating");
      expect(views.view([...store.identities.values()][1]).cardStatus).toBe("waiting");
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(calls).toEqual(["tokenURI"]); // the viewed record's card, and nothing about its holder or contract
      expect(views.view(viewed).cardStatus).toBe("current");
      calls.length = 0;
      store.apply(registered(25_001, 25_001n));
      for (let i = 0; i < 100 && views.read < 1; i++) await new Promise((resolve) => setTimeout(resolve, 5));
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(calls.filter((call) => call.startsWith("ownerOf"))).toEqual(["ownerOf 25001"]);
      const oldest = [...store.identities.values()][0];
      views.mark({ holders: new Set([oldest.ubid]), cards: new Set(), contracts: new Set() });
      for (let i = 0; i < 100 && views.read < 2; i++) await new Promise((resolve) => setTimeout(resolve, 5));
      expect(calls.filter((call) => call.startsWith("ownerOf"))).toEqual(["ownerOf 25001", "ownerOf 1"]);
    } finally { views.stop(); }
  });

  it("event-only mode keeps a short list of who might need a read, fed by events and marks, and walks nobody", async () => {
    const store = new ProjectionStore(CHAIN, ADAPTER);
    for (let token = 1; token <= 3_000; token++) store.apply(registered(token, BigInt(token)));
    const { client, calls } = fakeChain();
    const views = new ViewCache(store, client, { eventOnly: true, batch: 5, concurrency: 1, tickMs: 5, gapMs: 0 });
    const candidates = () => (views as unknown as { candidates(): IdentityState[] }).candidates().map((i) => i.tokenId);
    // Three thousand identities from before this process, and nobody to look at.
    expect(candidates()).toEqual([]);
    views.start();
    try {
      // An event makes one a candidate, and only that one.
      store.apply(registered(3_001, 3_001n));
      expect(candidates()).toEqual([3_001n]);
      for (let i = 0; i < 100 && views.read < 1; i++) await new Promise((resolve) => setTimeout(resolve, 5));
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(calls.filter((c) => c.startsWith("ownerOf"))).toEqual(["ownerOf 3001"]);
      expect(candidates()).toEqual([]); // read, so no longer one
      // A marked contract makes every identity bound to it one, until its facts are read.
      calls.length = 0;
      views.mark({ holders: new Set(), cards: new Set(), contracts: new Set([PUNKS]) });
      expect(candidates().length).toBe(3_001);
      for (let i = 0; i < 400 && candidates().length > 0; i++) await new Promise((resolve) => setTimeout(resolve, 5));
      expect(candidates()).toEqual([]);
      expect(calls.filter((c) => c === "name").length).toBe(1); // the contract's facts, once
    } finally { views.stop(); }
  });

  /** One registered Normie, with a card an earlier version of the reader stored. */
  function outdated(sources: { tokenUri?: string | null; agentUri?: string | null } | undefined, tokens = [7n]) {
    const store = new ProjectionStore(CHAIN, ADAPTER);
    tokens.forEach((t, i) => store.apply(registered(i + 1, t)));
    const { client, calls } = fakeChain();
    const read = (client as unknown as { readContract: (a: any) => Promise<unknown> }).readContract;
    (client as unknown as { readContract: (a: any) => Promise<unknown> }).readContract = async (args) => {
      if (args.functionName !== "tokenURI") return read(args);
      calls.push(`tokenURI ${args.args[0]}`);
      return "https://tokens.example/7.json";
    };
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ name: "Normie #7", services: [{ name: "A2A", endpoint: "https://agent.example/card" }] }), { headers: { "content-type": "application/json" } }));
    const advisories = new AdvisoryStore();
    const old = { image: null, name: "Normie #7", description: null, source: "token" as const };
    const ids = [...store.identities.values()];
    advisories.write({ cards: new Map(ids.map((id) => [id.ubid, { key: cardKey(id).replace(/^\d+:/, "3:"), card: old, ...(sources ? { sources } : {}), at: Date.now() }])) });
    return { store, client, calls, advisories, ids };
  }

  it("a card an earlier version stored is shown as it is, and read again when its profile is viewed - from its stored URIs, with no chain read", async () => {
    const { store, client, calls, advisories, ids } = outdated({ tokenUri: "https://tokens.example/7.json", agentUri: null });
    const views = new ViewCache(store, client, { eventOnly: true, tickMs: 5, gapMs: 0 }, advisories);
    views.start();
    try {
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(views.view(ids[0])).toMatchObject({ cardStatus: "waiting", card: { name: "Normie #7" } }); // nothing sweeps it
      views.requestCardRefresh(ids[0]);
      expect(views.view(ids[0]).cardStatus).toBe("updating");
      for (let i = 0; i < 100 && views.view(ids[0]).cardStatus !== "current"; i++) await new Promise((resolve) => setTimeout(resolve, 5));
      expect(views.view(ids[0]).cardStatus).toBe("current");
      expect(advisories.card(ids[0].ubid)?.key).toBe(cardKey(ids[0]));
      expect(calls).toEqual([]);
    } finally { views.stop(); vi.unstubAllGlobals(); }
  });

  it("an out-of-date card with no URIs stored reads them from the chain, once", async () => {
    const { store, client, calls, advisories, ids } = outdated(undefined);
    const views = new ViewCache(store, client, { eventOnly: true, tickMs: 5, gapMs: 0 }, advisories);
    views.start();
    try {
      views.requestCardRefresh(ids[0]);
      for (let i = 0; i < 100 && views.view(ids[0]).cardStatus !== "current"; i++) await new Promise((resolve) => setTimeout(resolve, 5));
      views.requestCardRefresh(ids[0]);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(calls).toEqual(["tokenURI 7"]);
      expect(advisories.card(ids[0].ubid)?.sources).toEqual({ tokenUri: "https://tokens.example/7.json", agentUri: null });
    } finally { views.stop(); vi.unstubAllGlobals(); }
  });

  it("an out-of-date card waits, and says so, while the RPC allowance is spent", async () => {
    const { store, client, calls, advisories, ids } = outdated(undefined);
    let allowed = false;
    const views = new ViewCache(store, client, { eventOnly: true, tickMs: 5, gapMs: 0, canReadRpc: () => allowed }, advisories);
    views.start();
    try {
      views.requestCardRefresh(ids[0]);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(views.view(ids[0]).cardStatus).toBe("waiting");
      expect(calls).toEqual([]);
      allowed = true;
      for (let i = 0; i < 100 && views.view(ids[0]).cardStatus !== "current"; i++) await new Promise((resolve) => setTimeout(resolve, 5));
      expect(views.view(ids[0]).cardStatus).toBe("current");
    } finally { views.stop(); vi.unstubAllGlobals(); }
  });

  it("the slow backfill reads out-of-date cards one at a time, newest first, at its hourly rate - and not at all when off", async () => {
    const off = outdated(undefined, [7n, 8n, 9n]);
    const idle = new ViewCache(off.store, off.client, { eventOnly: true, tickMs: 5, gapMs: 0 }, off.advisories);
    idle.start();
    try {
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(off.calls).toEqual([]);
    } finally { idle.stop(); }

    const on = outdated(undefined, [7n, 8n, 9n]);
    // 36,000 an hour is one every 100ms.
    const views = new ViewCache(on.store, on.client, { eventOnly: true, tickMs: 5, gapMs: 0, backfillPerHour: 36_000 }, on.advisories);
    views.start();
    try {
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(on.calls).toEqual(["tokenURI 9"]);
      for (let i = 0; i < 100 && on.calls.length < 3; i++) await new Promise((resolve) => setTimeout(resolve, 10));
      expect(on.calls).toEqual(["tokenURI 9", "tokenURI 8", "tokenURI 7"]);
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(on.calls).toHaveLength(3); // all current: nothing left to read
    } finally { views.stop(); vi.unstubAllGlobals(); }
  });

  it("adds URI provenance to an old advisory database without invalidating its cards", () => {
    const log = new EventLog(":memory:", { chainId: CHAIN, adapter: ADAPTER, fromBlock: 0n });
    log.connection.exec("CREATE TABLE advisory_meta (key TEXT PRIMARY KEY, value TEXT); INSERT INTO advisory_meta VALUES ('schema', '1'); CREATE TABLE advisory_cards (ubid TEXT PRIMARY KEY, key TEXT, card TEXT, at INTEGER)");
    const card = { name: "Zori", image: null, description: null, source: "agent" as const };
    log.connection.prepare("INSERT INTO advisory_cards VALUES (?, ?, ?, ?)").run(UBID7, "existing-key", JSON.stringify(card), 123);
    const first = new AdvisoryStore(log.connection);
    expect(first.card(UBID7)).toEqual({ key: "existing-key", card, at: 123 });
    const sources = { tokenUri: "https://example.com/token.json", agentUri: "https://example.com/agent.json" };
    first.write({ cards: new Map([[UBID7, { key: "existing-key", card, at: 123, sources }]]) });
    expect(new AdvisoryStore(log.connection).card(UBID7)).toEqual({ key: "existing-key", card, at: 123, sources });
    log.close();
  });

  it("a registry read the RPC didn't answer keeps the name it had, and is asked again after the backoff - not stored as pending for a day", async () => {
    const store = new ProjectionStore(CHAIN, ADAPTER);
    store.apply(registered(1));
    const id = store.identities.get(UBID7)!;
    id.agentIds = [7n];
    const registry = "0x8004a169fb4a3325136eb29fa0ceb6d2e539a432";
    let available = true;
    let name = "Normie #7 - Zori";
    const { client } = fakeChain();
    const read = client.readContract.bind(client);
    (client as unknown as { readContract: (a: any) => Promise<unknown> }).readContract = async (args) => {
      if (args.functionName === "identityRegistry") return registry;
      if (args.functionName === "tokenURI") {
        if (args.address === registry && !available) throw new Error("temporary metadata outage");
        return `data:application/json,${encodeURIComponent(JSON.stringify(args.address === registry ? { name, description: "Agent description" } : { name: "Normie #7", image: "https://example.com/token.png" }))}`;
      }
      return read(args);
    };
    const views = new ViewCache(store, client, { retryMs: 100, staleMs: 1000 });
    await views.refreshMany([id]);
    expect(views.summary(id).agentName).toBe(name);
    available = false;
    await views.refreshMany([id], true);
    expect(views.summary(id).agentName).toBe(name); // the reading we had stands
    expect(views.summary(id).card?.agentMetadataPending).toBeUndefined(); // a failed ask is not a pending card
    available = true;
    name = "Zori updated";
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 101);
    try {
      await views.refreshMany([id]); // past retryMs: the marked card is read again
      expect(views.summary(id).agentName).toBe(name);
      expect(views.summary(id).card?.agentMetadataPending).toBeUndefined();
    } finally { clock.mockRestore(); }
  });

  it("a registration file that isn't there yet is fetched again after minutes from the stored URI, with no RPC, then less often", async () => {
    const store = new ProjectionStore(CHAIN, ADAPTER);
    store.apply(registered(1));
    const id = store.identities.get(UBID7)!;
    id.agentIds = [7n];
    const registry = "0x8004a169fb4a3325136eb29fa0ceb6d2e539a432";
    const { client, calls } = fakeChain(true);
    const read = client.readContract.bind(client);
    (client as unknown as { readContract: (a: any) => Promise<unknown> }).readContract = async (args) => {
      if (args.functionName === "identityRegistry") return registry;
      if (args.functionName === "tokenURI") {
        calls.push(`tokenURI ${args.address === registry ? "registry" : "token"}`);
        return args.address === registry ? "https://agents.example/7.json" : `data:application/json,${encodeURIComponent(JSON.stringify({ name: "Normie #7" }))}`;
      }
      return read(args);
    };
    let published = false;
    vi.stubGlobal("fetch", async () => (published ? new Response(JSON.stringify({ name: "Normie #7 - Zori" }), { headers: { "content-type": "application/json" } }) : new Response("not yet", { status: 404 })));
    const views = new ViewCache(store, client, { gapMs: 0, tickMs: 5, retryMs: 100, missStaleMs: 350, eventOnly: true });
    try {
      await views.refreshMany([id], true);
      expect(views.summary(id).card?.agentMetadataPending).toBe(true); // the file 404s: pending, URIs kept
      expect(views.summary(id).agentName).toBeNull();
      const rpc = calls.filter((c) => c.startsWith("tokenURI")).length;
      const t0 = Date.now();
      const clock = vi.spyOn(Date, "now").mockReturnValue(t0 + 50);
      try {
        await views.refreshMany([id]); // too soon
        expect(views.summary(id).card?.agentMetadataPending).toBe(true);
        clock.mockReturnValue(t0 + 101);
        await views.refreshMany([id]); // past the first wait: fetched again - still not there
        expect(views.summary(id).card?.agentMetadataPending).toBe(true);
        clock.mockReturnValue(t0 + 101 + 150);
        await views.refreshMany([id]); // the wait doubled to 200: too soon
        expect(views.summary(id).card?.agentMetadataPending).toBe(true);
        published = true;
        clock.mockReturnValue(t0 + 101 + 201);
        await views.refreshMany([id]); // and now it is there
        expect(views.summary(id).agentName).toBe("Normie #7 - Zori");
        expect(views.summary(id).card?.agentMetadataPending).toBeUndefined();
      } finally { clock.mockRestore(); }
      expect(calls.filter((c) => c.startsWith("tokenURI")).length).toBe(rpc); // every retry reused the stored URIs
    } finally { vi.unstubAllGlobals(); }
  });

  it("a registration file the registry says has moved is read from the new address at once, with no chain read - not from the stored one for ever", async () => {
    // What happened to ten thousand agents of one collection: the project moved its files to a new
    // host and said so on the registry (AgentURISet). The old host went away, and every retry asked it.
    const store = new ProjectionStore(CHAIN, ADAPTER);
    store.apply(registered(1));
    store.apply({ blockNumber: 2n, logIndex: 0, eventName: "AgentBound", args: { agentId: 7n, standard: Standard.ERC721, boundAddress: PUNKS, tokenId: 7n, registeredBy: ALICE } });
    const id = store.identities.get(UBID7)!;
    const registry = "0x8004a169fb4a3325136eb29fa0ceb6d2e539a432";
    const { client, calls } = fakeChain(true);
    const read = client.readContract.bind(client);
    (client as unknown as { readContract: (a: any) => Promise<unknown> }).readContract = async (args) => {
      if (args.functionName === "identityRegistry") return registry;
      if (args.functionName === "tokenURI") {
        calls.push(`tokenURI ${args.address === registry ? "registry" : "token"}`);
        return args.address === registry ? "https://old.example/7.json" : `data:application/json,${encodeURIComponent(JSON.stringify({ name: "Compa #7" }))}`;
      }
      return read(args);
    };
    const asked: string[] = [];
    vi.stubGlobal("fetch", async (url: string | URL) => {
      asked.push(String(url));
      if (String(url).startsWith("https://old.example/")) throw new TypeError("fetch failed"); // the host is gone
      return new Response(JSON.stringify({ name: "Compa #7 - Zori" }), { headers: { "content-type": "application/json" } });
    });
    const views = new ViewCache(store, client, { gapMs: 0, tickMs: 5, retryMs: 60_000, missStaleMs: 6 * 3_600_000, eventOnly: true, rpcRoom: () => 0 });
    try {
      await views.refreshMany([id], true);
      expect(views.summary(id).card?.agentMetadataPending).toBe(true);
      expect(views.advisories.card(UBID7)?.sources?.agentUri).toBe("https://old.example/7.json");
      const rpc = calls.filter((c) => c.startsWith("tokenURI")).length;
      await views.refreshMany([id]); // the wait isn't up, and nothing has changed: not asked again
      expect(views.summary(id).card?.agentMetadataPending).toBe(true);

      // The registry says where the file is now. The wait isn't up either, but this is news.
      store.apply({ blockNumber: 3n, logIndex: 0, eventName: "AgentURISet", args: { agentId: 7n, newURI: "https://new.example/7.json" } });
      expect((views as unknown as { nextBatch: () => IdentityState[] }).nextBatch().map((i) => i.ubid)).toEqual([]); // no allowance, and it isn't yet a fetch-only retry
      await views.refreshMany([id]);
      expect(asked.at(-1)).toBe("https://new.example/7.json");
      expect(views.summary(id).agentName).toBe("Compa #7 - Zori");
      expect(views.summary(id).card?.agentMetadataPending).toBeUndefined();
      expect(views.advisories.card(UBID7)?.sources?.agentUri).toBe("https://new.example/7.json");
      expect(calls.filter((c) => c.startsWith("tokenURI")).length).toBe(rpc); // the event said where: the chain wasn't asked
    } finally { vi.unstubAllGlobals(); }
  });

  it("a pending card whose wait is up is retried though the minute's chain allowance is spent: its retry is a fetch", async () => {
    const store = new ProjectionStore(CHAIN, ADAPTER);
    for (const token of [7n, 8n]) store.apply(registered(Number(token), token));
    for (const token of [7n, 8n]) {
      store.apply({ blockNumber: 10n + token, logIndex: 0, eventName: "AgentBound", args: { agentId: token, standard: Standard.ERC721, boundAddress: PUNKS, tokenId: token, registeredBy: ALICE } });
    }
    const registry = "0x8004a169fb4a3325136eb29fa0ceb6d2e539a432";
    const { client } = fakeChain(true);
    const read = client.readContract.bind(client);
    (client as unknown as { readContract: (a: any) => Promise<unknown> }).readContract = async (args) => {
      if (args.functionName === "identityRegistry") return registry;
      if (args.functionName === "tokenURI") return args.address === registry ? `https://agents.example/${args.args[0]}.json` : `data:application/json,${encodeURIComponent(JSON.stringify({ name: "Compa" }))}`;
      return read(args);
    };
    vi.stubGlobal("fetch", async () => new Response("not yet", { status: 404 }));
    let room = Infinity;
    const views = new ViewCache(store, client, { gapMs: 0, tickMs: 5, retryMs: 100, missStaleMs: 350, eventOnly: true, rpcRoom: () => room });
    const next = () => (views as unknown as { nextBatch: () => IdentityState[] }).nextBatch().map((i) => i.tokenId);
    try {
      await views.refreshMany([...store.identities.values()], true); // both pending, to be tried again in 100
      room = 0;
      const t0 = Date.now();
      const clock = vi.spyOn(Date, "now").mockReturnValue(t0 + 50);
      try {
        expect(next()).toEqual([]); // too soon
        clock.mockReturnValue(t0 + 500);
        expect(next().sort()).toEqual([7n, 8n]); // no allowance left, and both are retried all the same
      } finally { clock.mockRestore(); }
    } finally { vi.unstubAllGlobals(); }
  });

  it("the day's chain allowance spent, the worker still fetches the files that weren't there - and asks the chain nothing", async () => {
    // What kept ten thousand cards waiting: the allowance ran out each morning, and the worker stopped whole until midnight.
    const store = new ProjectionStore(CHAIN, ADAPTER);
    store.apply(registered(1));
    store.apply({ blockNumber: 2n, logIndex: 0, eventName: "AgentBound", args: { agentId: 7n, standard: Standard.ERC721, boundAddress: PUNKS, tokenId: 7n, registeredBy: ALICE } });
    const id = store.identities.get(UBID7)!;
    const registry = "0x8004a169fb4a3325136eb29fa0ceb6d2e539a432";
    const { client, calls } = fakeChain(true);
    const read = client.readContract.bind(client);
    (client as unknown as { readContract: (a: any) => Promise<unknown> }).readContract = async (args) => {
      if (args.functionName === "identityRegistry") return registry;
      if (args.functionName === "tokenURI") return args.address === registry ? "https://agents.example/7.json" : `data:application/json,${encodeURIComponent(JSON.stringify({ name: "Compa #7" }))}`;
      return read(args);
    };
    let published = false;
    vi.stubGlobal("fetch", async () => (published ? new Response(JSON.stringify({ name: "Compa #7 - Zori" }), { headers: { "content-type": "application/json" } }) : new Response("not yet", { status: 404 })));
    let spent = false;
    let on = true;
    const views = new ViewCache(store, client, { gapMs: 0, tickMs: 5, retryMs: 20, missStaleMs: 40, eventOnly: true, canReadRpc: () => !spent, canFetch: () => on, rpcRoom: () => (spent ? 0 : Infinity) });
    try {
      await views.refreshMany([id], true); // not there: pending
      expect(views.summary(id).card?.agentMetadataPending).toBe(true);
      spent = true;
      on = false;
      published = true;
      const before = calls.length;
      views.start();
      await new Promise((resolve) => setTimeout(resolve, 120));
      expect(views.summary(id).card?.agentMetadataPending).toBe(true); // switched off: nothing is fetched
      on = true;
      await vi.waitFor(() => expect(views.summary(id).agentName).toBe("Compa #7 - Zori"), { timeout: 2000 });
      expect(views.summary(id).card?.agentMetadataPending).toBeUndefined();
      expect(calls.slice(before)).toEqual([]); // and the chain was asked nothing
    } finally {
      views.stop();
      vi.unstubAllGlobals();
    }
  });

  it("a restart carries on a pending card's wait: the file that wasn't there is not fetched again the moment the process is back", async () => {
    const store = new ProjectionStore(CHAIN, ADAPTER);
    store.apply(registered(1));
    const id = store.identities.get(UBID7)!;
    id.agentIds = [7n];
    const registry = "0x8004a169fb4a3325136eb29fa0ceb6d2e539a432";
    const { client } = fakeChain(true);
    const read = client.readContract.bind(client);
    (client as unknown as { readContract: (a: any) => Promise<unknown> }).readContract = async (args) => {
      if (args.functionName === "identityRegistry") return registry;
      if (args.functionName === "tokenURI") return args.address === registry ? "https://agents.example/7.json" : `data:application/json,${encodeURIComponent(JSON.stringify({ name: "Normie #7" }))}`;
      return read(args);
    };
    let fetched = 0;
    vi.stubGlobal("fetch", async () => (fetched++, new Response("not yet", { status: 404 })));
    const log = new EventLog(":memory:", { chainId: CHAIN, adapter: ADAPTER, fromBlock: 1n });
    const opts = { gapMs: 0, tickMs: 5, retryMs: 100, missStaleMs: 350, eventOnly: true };
    const started = () => new ViewCache(store, client, opts, new AdvisoryStore(log.connection));
    const t0 = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(t0);
    try {
      const first = started();
      await first.refreshMany([id], true); // not there: pending, to be tried again in 100
      clock.mockReturnValue(t0 + 101);
      await first.refreshMany([id]); // still not there: now in 200
      expect(fetched).toBe(2);
      expect(first.advisories.cardMeta(UBID7)).toMatchObject({ pending: true, wait: 200 });

      // The process stops and starts. The wait is in the file, so 150 later is still too soon.
      const second = started();
      expect(second.advisories.cardMeta(UBID7)).toMatchObject({ pending: true, wait: 200 });
      clock.mockReturnValue(t0 + 101 + 150);
      await second.refreshMany([id]);
      expect(fetched).toBe(2);
      clock.mockReturnValue(t0 + 101 + 201);
      await second.refreshMany([id]); // past it: tried, and the wait is the longest there is
      expect(fetched).toBe(3);
      expect(started().advisories.cardMeta(UBID7)?.wait).toBe(350);

      // A pending card an earlier build stored has no wait: it has been failing for a while, and waits the longest.
      log.connection.prepare("UPDATE advisory_cards SET wait = NULL").run();
      const third = started();
      const at = third.advisories.cardMeta(UBID7)!.at;
      clock.mockReturnValue(at + 300);
      await third.refreshMany([id]);
      expect(fetched).toBe(3);
      clock.mockReturnValue(at + 351);
      await third.refreshMany([id]);
      expect(fetched).toBe(4);
      expect(third.advisories.cardMeta(UBID7)?.wait).toBe(350);
    } finally { clock.mockRestore(); vi.unstubAllGlobals(); }
  });

  it("takes on what the minute's request allowance still covers, and starts nothing it can't finish", async () => {
    const store = new ProjectionStore(CHAIN, ADAPTER);
    for (let token = 1; token <= 40; token++) store.apply(registered(token, BigInt(token)));
    const { client, calls } = fakeChain();
    // An allowance of 16 requests a minute, counted as the chain is asked; the test turns the minute.
    let used = 0;
    const counting = new Proxy(client, { get: (t, k) => (k === "readContract" ? async (a: unknown) => { used++; return (t as any).readContract(a); } : (t as any)[k]) }) as PublicClient;
    const lines: string[] = [];
    const views = new ViewCache(store, counting, { eventOnly: true, batch: 10, concurrency: 1, tickMs: 5, gapMs: 0, rpcRoom: () => Math.max(0, 16 - used), log: (l) => lines.push(l) });
    const all = [...store.identities.values()];
    views.start();
    try {
      views.mark({ holders: new Set(), cards: new Set(all.map((i) => i.ubid)), contracts: new Set() });
      await new Promise((resolve) => setTimeout(resolve, 80));
      // Stopped inside the allowance, with room it couldn't use for a whole record left over.
      expect(used).toBeLessThanOrEqual(16);
      expect(used).toBeGreaterThan(8);
      const first = used;
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(used).toBe(first); // and waits there
      const readSoFar = all.filter((i) => views.advisories.cardMeta(i.ubid)).length;
      expect(readSoFar).toBeGreaterThan(0);
      expect(readSoFar).toBeLessThan(40);
      used = 0; // the next minute
      await new Promise((resolve) => setTimeout(resolve, 80));
      expect(all.filter((i) => views.advisories.cardMeta(i.ubid)).length).toBeGreaterThan(readSoFar);
      expect(used).toBeLessThanOrEqual(16);
      // Nothing was begun and then refused.
      expect(lines.filter((l) => l.includes("didn't answer"))).toEqual([]);
      expect(calls.length).toBeGreaterThan(0);
    } finally { views.stop(); }
  });

  it("asks again only for the lookup the RPC didn't answer, not the one it did", async () => {
    const store = new ProjectionStore(CHAIN, ADAPTER);
    store.apply(registered(1));
    const id = store.identities.get(UBID7)!;
    id.agentIds = [7n];
    const registry = "0x8004a169fb4a3325136eb29fa0ceb6d2e539a432";
    const { client } = fakeChain(true);
    const read = client.readContract.bind(client);
    const asked: string[] = [];
    let registryAnswers = false;
    (client as unknown as { readContract: (a: any) => Promise<unknown> }).readContract = async (args) => {
      if (args.functionName === "identityRegistry") return registry;
      if (args.functionName === "tokenURI") {
        const which = args.address === registry ? "registry" : "token";
        asked.push(which);
        if (which === "registry" && !registryAnswers) throw new HttpRequestError({ url: "https://rpc.example", details: "RPC request budget exhausted" });
        return which === "registry" ? `data:application/json,${encodeURIComponent(JSON.stringify({ name: "Zori" }))}` : `data:application/json,${encodeURIComponent(JSON.stringify({ name: "Normie #7" }))}`;
      }
      return read(args);
    };
    const views = new ViewCache(store, client, { gapMs: 0, tickMs: 5, retryMs: 1, eventOnly: true });
    await views.refreshMany([id], true);
    expect(asked).toEqual(["token", "registry"]);
    expect(views.advisories.card(UBID7)).toBeNull(); // not a reading: nothing stored
    registryAnswers = true;
    await new Promise((resolve) => setTimeout(resolve, 5));
    await views.refreshMany([id]);
    expect(asked).toEqual(["token", "registry", "registry"]); // the token's URI was kept from the first try
    expect(views.summary(id)).toMatchObject({ agentName: "Zori" });
    expect(views.advisories.card(UBID7)?.sources).toMatchObject({ agentUri: expect.stringContaining("Zori") });
  });

  it("queues an opened older profile without reading on the request, then refreshes it before the bulk backlog", async () => {
    const store = new ProjectionStore(CHAIN, ADAPTER);
    for (let token = 1; token <= 5; token++) store.apply(registered(token, BigInt(token)));
    const { client, calls } = fakeChain();
    const views = new ViewCache(store, client, { batch: 1, concurrency: 1, tickMs: 5, gapMs: 0 });
    const oldest = [...store.identities.values()][0];
    views.requestCardRefresh(oldest);
    views.requestCardRefresh(oldest);
    expect(calls).toEqual([]);
    views.start();
    try {
      for (let attempt = 0; attempt < 100 && views.read < 5; attempt++) await new Promise((resolve) => setTimeout(resolve, 5));
      const holders = calls.filter((call) => call.startsWith("ownerOf"));
      expect(holders[0]).toBe("ownerOf 1");
      expect(holders.filter((call) => call === "ownerOf 1")).toHaveLength(1);
      expect(views.read).toBe(5);
    } finally { views.stop(); }
  });

  it("names the live agent and the ones it superseded (J-2)", () => {
    const store = new ProjectionStore(CHAIN, ADAPTER);
    store.apply(registered(1));
    const id = store.identities.get(UBID7)!;
    const { client } = fakeChain();
    const views = new ViewCache(store, client);
    expect(views.view(id)).toMatchObject({ agentId: null, supersededAgentIds: [] });
    id.agentIds = [3n, 9n];
    expect(views.view(id)).toMatchObject({ agentId: 9n, supersededAgentIds: [3n] });
  });

  it("answers from memory before the chain has been read, with the chain facts unknown", () => {
    const store = new ProjectionStore(CHAIN, ADAPTER);
    store.apply(registered(1));
    const { client, calls } = fakeChain();
    const views = new ViewCache(store, client);

    const [v] = views.views();
    expect(calls).toEqual([]); // no RPC on the request path
    expect(v.ubid).toBe(UBID7);
    expect(v.currentControllerHolder).toBeNull();
    expect(v.contractName).toBeNull();
    expect(v.subjectLabel).toBe("0xcf7e…0fc9 #7");
    expect(v.trustBase).toBeNull();
    expect(v.advisoryAt).toBeNull();
    expect(v.reputation.stars).toBe(0); // the record's own facts are always there
  });

  it("merges the advisory once the worker has read the chain, and still reads nothing on request", async () => {
    const store = new ProjectionStore(CHAIN, ADAPTER);
    store.apply(registered(1));
    const { client, calls } = fakeChain();
    const views = new ViewCache(store, client);

    await views.refresh(store.identities.get(UBID7)!);
    const before = calls.length;
    const [v] = views.views();
    expect(calls.length).toBe(before);
    expect(v.currentControllerHolder).toBe(ALICE);
    expect(v.flags.currentlyOwnerless).toBe(false);
    expect(v.contractName).toBe("DemoPunks");
    expect(v.subjectLabel).toBe("DemoPunks #7");
    expect(v.trustBase?.isEoa).toBe(true);
    expect(v.advisoryAt).not.toBeNull();
    // the collection's own card, and its image standing in for a token that has none
    expect(v.collection).toEqual({ name: "DemoPunks", description: "Ten punks.", image: "/ipfs/bafyimg", externalLink: "https://punks.example" });
    expect(v.image).toBe("/ipfs/bafyimg");
  });

  it("the worker reads every identity once, then rests until something is stale or marked - a page view reads nothing", async () => {
    const store = new ProjectionStore(CHAIN, ADAPTER);
    store.apply(registered(1));
    const { client, calls } = fakeChain();
    const views = new ViewCache(store, client, { gapMs: 0, tickMs: 5, staleMs: 60_000 });
    views.start();
    try {
      for (let i = 0; i < 50 && views.read < 1; i++) await new Promise((r) => setTimeout(r, 5));
      expect(views.read).toBe(1);
      const after = calls.length;
      await new Promise((r) => setTimeout(r, 30));
      expect(calls.length).toBe(after); // nothing stale: no further reads
      views.view(store.identities.get(UBID7)!); // someone opens the page
      views.views();
      await new Promise((r) => setTimeout(r, 30));
      expect(calls.length).toBe(after);
    } finally {
      views.stop();
    }
  });

  it("reads unread identities newest first, and one the collection watcher marked before those", async () => {
    const store = new ProjectionStore(CHAIN, ADAPTER);
    for (const [block, token] of [[1, 1n], [2, 2n], [3, 3n], [4, 4n]] as const) store.apply(registered(block, token));
    const { client, calls } = fakeChain();
    const views = new ViewCache(store, client, { concurrency: 1, gapMs: 0, tickMs: 5 });
    views.mark({ holders: new Set([computeUbid(CHAIN, ADAPTER, Standard.ERC721, PUNKS, 2n)]), cards: new Set(), contracts: new Set() }); // #2 changed hands
    views.start();
    try {
      for (let i = 0; i < 100 && views.read < 4; i++) await new Promise((r) => setTimeout(r, 5));
      expect(calls.filter((c) => c.startsWith("ownerOf"))).toEqual(["ownerOf 2", "ownerOf 4", "ownerOf 3", "ownerOf 1"]);
    } finally {
      views.stop();
    }
  });

  it("reads a batch's holders in one Multicall3 call where the chain has one", async () => {
    const store = new ProjectionStore(CHAIN, ADAPTER);
    for (const [block, token] of [[1, 1n], [2, 2n], [3, 3n], [4, 4n]] as const) store.apply(registered(block, token));
    const { client, calls } = fakeChain(true);
    const views = new ViewCache(store, client, { gapMs: 0, tickMs: 5 });
    views.start();
    try {
      for (let i = 0; i < 100 && views.read < 4; i++) await new Promise((r) => setTimeout(r, 5));
      // name() and contractURI are read once per address, so only the holder reads are asserted
      expect(calls.filter((c) => c.startsWith("multicall") || c.startsWith("ownerOf"))).toEqual(["multicall ownerOf 4,ownerOf 3,ownerOf 2,ownerOf 1"]);
      expect(views.views().every((v) => v.currentControllerHolder === ALICE && v.contractName === "DemoPunks")).toBe(true);
    } finally {
      views.stop();
    }
  });

  it("falls back to single calls only when Multicall3 itself is missing, and stays there", async () => {
    const store = new ProjectionStore(CHAIN, ADAPTER);
    for (const [block, token] of [[1, 1n], [2, 2n]] as const) store.apply(registered(block, token));
    const { client, calls } = fakeChain(true);
    (client as unknown as { multicall: () => Promise<never> }).multicall = async () => {
      calls.push("multicall");
      throw new ContractFunctionZeroDataError({ functionName: "aggregate3" }); // no code at the Multicall3 address
    };
    const views = new ViewCache(store, client, { gapMs: 0, tickMs: 5, staleMs: 0 });
    await views.refreshMany([...store.identities.values()]);
    await views.refreshMany([...store.identities.values()]);
    expect(calls.filter((c) => c.startsWith("multicall"))).toEqual(["multicall"]);
    expect(calls.filter((c) => c.startsWith("ownerOf")).length).toBe(4);
    expect(views.views().every((v) => v.currentControllerHolder === ALICE)).toBe(true);
  });

  it("an RPC failure is no reading, not 'no holder' - the last reading stands and Multicall3 stays on", async () => {
    const store = new ProjectionStore(CHAIN, ADAPTER);
    store.apply(registered(1));
    const { client, calls } = fakeChain(true);
    const views = new ViewCache(store, client, { gapMs: 0, tickMs: 5 });
    await views.refreshMany([...store.identities.values()]);
    expect(views.views()[0].currentControllerHolder).toBe(ALICE);

    const working = (client as unknown as { multicall: unknown }).multicall;
    (client as unknown as { multicall: () => Promise<never> }).multicall = async () => {
      calls.push("multicall (429)");
      throw new HttpRequestError({ url: "https://rpc.example", status: 429, details: "Too Many Requests" });
    };
    views.mark({ holders: new Set([UBID7]), cards: new Set(), contracts: new Set() }); // it was transferred
    await views.refreshMany([...store.identities.values()]);
    const [v] = views.views();
    expect(v.currentControllerHolder).toBe(ALICE); // kept, not wiped
    expect(v.flags.currentlyOwnerless).toBe(false); // and never a false "ownerless"
    expect(calls.filter((c) => c.startsWith("ownerOf"))).toEqual([]); // no burst of single calls

    (client as unknown as { multicall: unknown }).multicall = working; // the RPC recovers
    await views.refreshMany([...store.identities.values()]);
    expect(calls.filter((c) => c.startsWith("multicall")).length).toBe(3); // still batching
  });

  it("a token URI read the RPC rejected is tried again, not stored as 'no picture' for a day", async () => {
    const store = new ProjectionStore(CHAIN, ADAPTER);
    store.apply(registered(1));
    const id = store.identities.get(UBID7)!;
    const { client, calls } = fakeChain(true);
    let busy = true;
    const read = client.readContract.bind(client);
    (client as unknown as { readContract: (a: any) => Promise<unknown> }).readContract = async (args) => {
      if (args.functionName !== "tokenURI") return read(args);
      calls.push(busy ? "tokenURI (budget)" : "tokenURI");
      if (busy) throw new HttpRequestError({ url: "https://rpc.example", status: 429, details: "RPC request budget exhausted; serving stored data" });
      return `data:application/json,${encodeURIComponent(JSON.stringify({ name: "Normie #7", image: "https://example.com/token.png" }))}`;
    };
    const views = new ViewCache(store, client, { gapMs: 0, tickMs: 5, retryMs: 100 });
    await views.refreshMany([id]);
    expect(views.views()[0].currentControllerHolder).toBe(ALICE); // the holder read stands
    expect(views.summary(id).card).toBeNull();
    expect(views.advisories.card(UBID7)).toBeNull(); // and nothing was stored as a reading
    busy = false;
    await views.refreshMany([id]); // the worker's next batch takes it again
    expect(views.summary(id).card?.image).toBe("https://example.com/token.png");
    expect(calls.filter((c) => c.startsWith("tokenURI"))).toEqual(["tokenURI (budget)", "tokenURI"]);
  });

  it("re-reads a card an earlier build stored after the RPC never answered the token URI", async () => {
    const store = new ProjectionStore(CHAIN, ADAPTER);
    store.apply(registered(1));
    const id = store.identities.get(UBID7)!;
    id.agentIds = [7n];
    const { client, calls } = fakeChain(true);
    const read = client.readContract.bind(client);
    (client as unknown as { readContract: (a: any) => Promise<unknown> }).readContract = async (args) => {
      if (args.functionName === "identityRegistry") throw new ContractFunctionRevertedError({ abi: [], functionName: "identityRegistry" });
      if (args.functionName !== "tokenURI") return read(args);
      calls.push("tokenURI");
      return `data:application/json,${encodeURIComponent(JSON.stringify({ name: "Normie #7", image: "https://example.com/token.png" }))}`;
    };
    const log = new EventLog(":memory:", { chainId: CHAIN, adapter: ADAPTER, fromBlock: 1n });
    const advisories = new AdvisoryStore(log.connection);
    // What the old code wrote when the budget said no: a pending card, URIs recorded as none read.
    const poisoned = { image: null, name: null, description: null, source: "agent" as const, agentMetadataPending: true };
    advisories.write({ cards: new Map([[UBID7, { key: cardKey(id), card: poisoned, sources: {}, at: Date.now() }]]) });
    const views = new ViewCache(store, client, { gapMs: 0, tickMs: 5, eventOnly: true }, advisories);
    await views.refreshMany([id]);
    expect(calls.filter((c) => c === "tokenURI")).toEqual(["tokenURI"]);
    expect(views.summary(id).card?.image).toBe("https://example.com/token.png");
  });

  it("a restart keeps what was waiting to be read: the watcher's mark is still there, and the holder is read", async () => {
    const store = new ProjectionStore(CHAIN, ADAPTER);
    store.apply(registered(1));
    const log = new EventLog(":memory:", { chainId: CHAIN, adapter: ADAPTER, fromBlock: 1n });
    const before = new AdvisoryStore(log.connection);
    before.write({ holders: new Map([[UBID7, { holder: "0x3c44cdddb6a900fa2b585dd299e03d12fa4293bc", ownerless: false, at: 1 }]]) });
    // The watcher saw token 7 move: the mark goes in with the checkpoint that passed the transfer.
    before.write({ watchedTo: 500n, marks: { holders: new Set([UBID7]), cards: new Set(), contracts: new Set() } });

    // The process stops before the worker's turn. The next one opens the same file.
    const after = new AdvisoryStore(log.connection);
    expect(after.watchedTo).toBe(500n);
    expect([...after.dirty.holders]).toEqual([UBID7]);
    const { client, calls } = fakeChain(true);
    const views = new ViewCache(store, client, { eventOnly: true, tickMs: 5, gapMs: 0 }, after);
    views.start();
    try {
      for (let i = 0; i < 100 && after.dirty.holders.size > 0; i++) await new Promise((resolve) => setTimeout(resolve, 5));
      expect(views.views()[0].currentControllerHolder).toBe(ALICE);
      expect(calls.filter((c) => c.includes("ownerOf"))).toEqual(["multicall ownerOf 7"]);
    } finally { views.stop(); }
    // Read, so no longer waiting - in the file too.
    expect([...new AdvisoryStore(log.connection).dirty.holders]).toEqual([]);
  });

  it("event-only mode reads the holder, and only the holder, of a record that has none - where Multicall3 makes that one call", async () => {
    const store = new ProjectionStore(CHAIN, ADAPTER);
    for (let token = 1; token <= 250; token++) store.apply(registered(token, BigInt(token)));
    // As after a restart: the records are there, nothing marks them new, and none has a holder reading.
    const { client, calls } = fakeChain(true);
    const views = new ViewCache(store, client, { eventOnly: true, tickMs: 5, gapMs: 0 });
    views.start();
    try {
      for (let i = 0; i < 200 && views.read < 250; i++) await new Promise((resolve) => setTimeout(resolve, 5));
      expect(views.read).toBe(250);
      expect(calls.length).toBe(3); // 100, 100 and 50 holders: three calls, no cards, no contract facts
      expect(calls.every((c) => c.startsWith("multicall ownerOf"))).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(calls.length).toBe(3); // and nothing more once they are read
    } finally { views.stop(); }
  });

  it("reads every holder again once when asked, holders only, and not again for the same label or after a restart", async () => {
    const store = new ProjectionStore(CHAIN, ADAPTER);
    for (let token = 1; token <= 150; token++) store.apply(registered(token, BigInt(token)));
    const log = new EventLog(":memory:", { chainId: CHAIN, adapter: ADAPTER, fromBlock: 1n });
    const advisories = new AdvisoryStore(log.connection);
    const STALE = "0x3c44cdddb6a900fa2b585dd299e03d12fa4293bc" as const;
    // Every record has a holder reading, and it is out of date: the chain says ALICE.
    advisories.write({ holders: new Map([...store.identities.keys()].map((u) => [u, { holder: STALE, ownerless: false, at: 1 }])) });
    const { client, calls } = fakeChain(true);
    const views = new ViewCache(store, client, { eventOnly: true, batch: 10, tickMs: 5, gapMs: 0 }, advisories);
    expect(views.rereadAllHolders("2026-12-21")).toBe(150);
    expect(views.rereadAllHolders("2026-12-21")).toBe(0);
    // Queued in the file: a process that stops here carries on where this one left off.
    expect(new AdvisoryStore(log.connection).reread.size).toBe(150);
    views.start();
    try {
      for (let i = 0; i < 200 && advisories.reread.size > 0; i++) await new Promise((resolve) => setTimeout(resolve, 5));
      expect(views.views().every((v) => v.currentControllerHolder === ALICE)).toBe(true);
      expect(calls.length).toBe(2); // 100 and 50, whatever the batch of full reads is
      expect(calls.every((c) => c.startsWith("multicall ownerOf"))).toBe(true);
    } finally { views.stop(); }
    const restarted = new ViewCache(store, client, { eventOnly: true }, new AdvisoryStore(log.connection));
    expect(restarted.rereadAllHolders("2026-12-21")).toBe(0);
    expect(restarted.rereadAllHolders("2027-01-05")).toBe(150);
  });

  it("asks again, ten at a time, for the holders a call of a hundred didn't answer", async () => {
    const store = new ProjectionStore(CHAIN, ADAPTER);
    for (let token = 1; token <= 30; token++) store.apply(registered(token, BigInt(token)));
    const { client } = fakeChain(true);
    const sizes: number[] = [];
    // A contract whose ownerOf is dear: more than ten in one call and the node answers none of them.
    (client as unknown as { multicall: (a: { contracts: unknown[] }) => Promise<unknown> }).multicall = async ({ contracts }) => {
      sizes.push(contracts.length);
      return contracts.map(() => (contracts.length > 10 ? { status: "failure", error: new HttpRequestError({ url: "https://rpc.example", details: "out of gas" }) } : { status: "success", result: ALICE }));
    };
    const views = new ViewCache(store, client, { eventOnly: true, tickMs: 5, gapMs: 0, retryMs: 60_000 });
    views.start();
    try {
      for (let i = 0; i < 200 && views.read < 30; i++) await new Promise((resolve) => setTimeout(resolve, 5));
      expect(views.read).toBe(30);
      expect(sizes).toEqual([30, 10, 10, 10]); // no two-minute wait between them
    } finally { views.stop(); }
  });

  it("preserves the holder when an individual multicall result fails without a contract answer", async () => {
    const store = new ProjectionStore(CHAIN, ADAPTER);
    store.apply(registered(1));
    const { client } = fakeChain(true);
    const views = new ViewCache(store, client);
    views.mark({ holders: new Set([UBID7]), cards: new Set(), contracts: new Set() });
    await views.refreshMany([...store.identities.values()]);
    (client as unknown as { multicall: () => Promise<unknown> }).multicall = async () => [
      { status: "failure", error: new HttpRequestError({ url: "https://rpc.example", details: "timeout" }) },
    ];
    views.mark({ holders: new Set([UBID7]), cards: new Set(), contracts: new Set() });
    await views.refreshMany([...store.identities.values()]);
    expect(views.views()[0].currentControllerHolder).toBe(ALICE);
    expect(views.views()[0].flags.currentlyOwnerless).toBe(false);

    (client as unknown as { multicall: () => Promise<unknown> }).multicall = async () => [
      { status: "failure", error: new ContractFunctionRevertedError({ abi: [], functionName: "ownerOf", message: "ERC721NonexistentToken(7)" }) },
    ];
    views.mark({ holders: new Set([UBID7]), cards: new Set(), contracts: new Set() });
    await views.refreshMany([...store.identities.values()]);
    expect(views.views()[0].currentControllerHolder).toBeNull();
    expect(views.views()[0].flags.currentlyOwnerless).toBe(true);
  });

  it("a token whose ownerOf reverts is ownerless; a read the RPC dropped is not", async () => {
    const store = new ProjectionStore(CHAIN, ADAPTER);
    store.apply(registered(1, 1n));
    store.apply(registered(2, 2n));
    const { client } = fakeChain(false);
    (client as unknown as { readContract: (a: { functionName: string; args?: unknown[] }) => Promise<unknown> }).readContract = async ({ functionName, args }) => {
      if (functionName !== "ownerOf") throw new Error("unused");
      if (args?.[0] === 1n) throw new ContractFunctionRevertedError({ abi: [], functionName: "ownerOf", message: "ERC721NonexistentToken(1)" });
      throw new HttpRequestError({ url: "https://rpc.example", details: "timeout" });
    };
    const views = new ViewCache(store, client);
    await views.refreshMany([...store.identities.values()]);
    const byToken = new Map(views.views().map((v) => [v.tokenId, v]));
    expect(byToken.get(1n)!.flags.currentlyOwnerless).toBe(true); // burned
    expect(byToken.get(2n)!.flags.currentlyOwnerless).toBeNull(); // unknown, and said so
    expect(byToken.get(2n)!.advisoryAt).toBeNull();
  });

  it("keeps what it read in the database, so a restart starts warm and reads nothing", async () => {
    const store = new ProjectionStore(CHAIN, ADAPTER);
    store.apply(registered(1));
    const log = new EventLog(":memory:", { chainId: CHAIN, adapter: ADAPTER, fromBlock: 0n });
    const first = fakeChain();
    await new ViewCache(store, first.client, {}, new AdvisoryStore(log.connection)).refresh(store.identities.get(UBID7)!);

    // The process restarts: a new store over the same file, a chain that counts from zero.
    const { client, calls } = fakeChain();
    const views = new ViewCache(store, client, { gapMs: 0, tickMs: 5 }, new AdvisoryStore(log.connection));
    const [v] = views.views();
    expect(v.currentControllerHolder).toBe(ALICE);
    expect(v.contractName).toBe("DemoPunks");
    expect(v.collection?.name).toBe("DemoPunks");
    views.start();
    try {
      await new Promise((r) => setTimeout(r, 30));
      expect(calls).toEqual([]); // nothing is stale, so nothing is read
    } finally {
      views.stop();
    }
  });

  it("reads a contract's facts once, and again only when the watcher marks the contract", async () => {
    const store = new ProjectionStore(CHAIN, ADAPTER);
    store.apply(registered(1));
    const { client, calls } = fakeChain();
    const views = new ViewCache(store, client);
    const ids = [...store.identities.values()];
    await views.refreshMany(ids);
    await views.refreshMany(ids);
    expect(calls.filter((c) => c === "name")).toEqual(["name"]);
    views.mark({ holders: new Set(), cards: new Set(), contracts: new Set([PUNKS]) }); // it emitted Upgraded
    await views.refreshMany(ids);
    expect(calls.filter((c) => c === "name")).toEqual(["name", "name"]);
  });

  it("checks the transactions statements cite in the background, once", async () => {
    const store = new ProjectionStore(CHAIN, ADAPTER);
    store.apply(registered(1));
    const real = `0x${"ab".repeat(32)}` as Hex;
    const made = `0x${"cd".repeat(32)}` as Hex;
    const zero = `0x${"00".repeat(32)}` as Hex;
    const rating = (block: number, variant: Hex) => ({
      blockNumber: BigInt(block),
      logIndex: 0,
      eventName: "Attested",
      args: { attester: ALICE, attestationType: AttestationType.RATING, ubid: UBID7, variant, data: "0x50", attestationId: computeAttestationId(CHAIN, ADAPTER, ALICE, UBID7, AttestationType.RATING, BigInt(block), variant, "0x50") },
    });
    store.apply(rating(2, real));
    store.apply(rating(3, made));
    const { client, calls } = fakeChain();
    let lookups = 0;
    (client as unknown as { getTransaction: (a: { hash: Hex }) => Promise<unknown> }).getTransaction = async ({ hash }) => {
      lookups++;
      if (hash === real) return { hash };
      throw new Error("not found");
    };
    const views = new ViewCache(store, client, { gapMs: 0, tickMs: 5 });
    expect(views.txRef(real)).toBeNull(); // not checked yet: the page shows no badge rather than reading the chain
    views.start();
    try {
      for (let i = 0; i < 100 && views.txRef(made) === null; i++) await new Promise((r) => setTimeout(r, 5));
      expect(views.txRef(real)).toBe("found");
      expect(views.txRef(made)).toBe("missing");
      await new Promise((r) => setTimeout(r, 30));
      expect(lookups).toBe(2);
    } finally {
      views.stop();
    }
    expect(referencesIn(AttestationType.RATING, zero, "0x50")).toEqual([]);
    expect(referencesIn(AttestationType.INTERACTION, zero, ("0x50" + "ef".repeat(32)) as Hex)).toEqual([`0x${"ef".repeat(32)}`]);
    expect(referencesIn(AttestationType.STAR, real, "0x01")).toEqual([]);
    expect(calls.filter((c) => c.startsWith("ownerOf")).length).toBeGreaterThan(0);
  });
});
