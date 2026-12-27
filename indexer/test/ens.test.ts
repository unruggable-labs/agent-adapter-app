import { DatabaseSync } from "node:sqlite";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { decodeFunctionData, encodeAbiParameters, encodeFunctionResult, hexToBytes, parseAbi, type Address, type Hex } from "viem";
import { labelhash, namehash } from "viem/ens";
import {
  ENS_BASE_REGISTRAR, ENS_GRAVEYARD, ENS_NAME_WRAPPER, ENS_V2_ETH_REGISTRY, EnsStore, EnsWorker, OFFCHAIN, SqlEns, ensViewOf, manifestFrom,
  type EnsRead, type EnsSource,
} from "../src/ens.js";
import type { PublicClient } from "viem";
import { EventLog } from "../src/eventlog.js";
import { ProjectionStore, type LogEvent } from "../src/projection.js";
import { openChain, Requests, requestsFile, takeRequests, type EnsWant } from "../src/reader.js";
import { ChainRuntime } from "../src/runtime.js";
import type { AddressInfo } from "node:net";
import { startServer } from "../src/server.js";
import { ensLanding, handleApi, type ApiChain } from "../src/service.js";
import { computeUbid, Standard } from "../src/ubid.js";
import { setFreshnessInterval } from "../src/statements.js";

// The server serves the built app's HTML from here. A stand-in, so the page test below doesn't
// depend on the app having been built (the checks run the indexer's tests without it).
const appDist = vi.hoisted(() => (process.env.APP_DIST = `${process.env.TMPDIR ?? "/tmp"}/adapter-ens-test-app-${process.pid}`));

const address = (n: number) => `0x${n.toString(16).padStart(40, "0")}` as Address;
const ALICE = address(0xa11ce);
const BOB = address(0xb0b);
const resolverAbi = parseAbi(["function text(bytes32 node, string key) view returns (string)", "function multicall(bytes[] data) view returns (bytes[])"]);

/** A name's v2 token id: its labelhash with the low 32 bits a counter. */
const v2Id = (label: string, version = 0n) => ((BigInt(labelhash(label)) >> 32n) << 32n) | version;
const v1Id = (label: string) => BigInt(labelhash(label));
const nameOfDns = (dns: Hex) => {
  const bytes = hexToBytes(dns);
  const labels: string[] = [];
  for (let i = 0; bytes[i]; i += bytes[i] + 1) labels.push(new TextDecoder().decode(bytes.slice(i + 1, i + 1 + bytes[i])));
  return labels.join(".");
};

/** A small ENS: who owns which token, which registries hang off which names, what the records say. */
function world() {
  const owners = new Map<string, Address>(); // `${contract}:${tokenId}`
  const v2 = new Map<string, { owner: Address; tokenId: bigint }>(); // `${registry}:${label}`: the name's current v2 token
  const subregistries = new Map<string, Address>(); // `${registry}:${label}`
  const parents = new Map<string, [Address, string]>();
  const texts = new Map<string, Record<string, string>>();
  const names = new Map<Hex, string>(); // what enswhois knows
  const offchain = new Set<string>();
  const state = { down: false, enswhoisDown: false, requests: 0 };
  const own = (contract: Address, tokenId: bigint, owner: Address) => owners.set(`${contract}:${tokenId}`, owner);
  const source: EnsSource = {
    async calls(calls) {
      state.requests++;
      if (state.down) return calls.map(() => undefined);
      return calls.map((c) => {
        const a = c.address.toLowerCase();
        const [x] = c.args as [never];
        switch (c.functionName) {
          case "ownerOf": return owners.get(`${a}:${x}`) ?? null; // a token nobody holds reverts
          case "getTokenId": { const label = [...v2].find(([k, t]) => k.startsWith(`${a}:`) && t.tokenId >> 32n === (x as bigint) >> 32n); return label ? label[1].tokenId : x; }
          case "findOwner": return v2.get(`${a}:${x}`)?.owner ?? address(0);
          case "findTokenId": return v2.get(`${a}:${x}`)?.tokenId ?? 0n;
          case "getSubregistry": return subregistries.get(`${a}:${x}`) ?? address(0);
          case "getParent": return parents.get(a) ?? null;
          case "getLabel": { const hit = [...v2].find(([, t]) => t.tokenId >> 32n === (x as bigint) >> 32n); return hit ? hit[0].split(":")[1] : ""; }
          case "resolve": {
            const name = nameOfDns(x as Hex);
            if (offchain.has(name)) return OFFCHAIN;
            const records = texts.get(name);
            if (!records) return null; // no resolver
            const asked = decodeFunctionData({ abi: resolverAbi, data: (c.args as [Hex, Hex])[1] }).args![0] as Hex[];
            const answers = asked.map((d) => encodeAbiParameters([{ type: "string" }], [records[(decodeFunctionData({ abi: resolverAbi, data: d }).args as [Hex, string])[1]] ?? ""]));
            return [encodeFunctionResult({ abi: resolverAbi, functionName: "multicall", result: answers }), address(0x5e5)];
          }
          default: throw new Error(`unexpected call ${c.functionName}`);
        }
      });
    },
    async nameOfNode(node) {
      if (state.enswhoisDown) throw new Error("enswhois answered 503");
      return names.get(node) ?? null;
    },
    texts: async (name, keys) => keys.map((k) => texts.get(name)?.[k] ?? null),
  };
  /** name.eth on v1, unwrapped, known to enswhois. */
  const v1 = (label: string, owner: Address, records?: Record<string, string>) => {
    own(ENS_BASE_REGISTRAR, v1Id(label), owner);
    names.set(namehash(`${label}.eth`), `${label}.eth`);
    if (records) texts.set(`${label}.eth`, records);
    return { contract: ENS_BASE_REGISTRAR, tokenId: v1Id(label), standard: 0 };
  };
  /** A name in a v2 registry. */
  const inV2 = (registry: Address, label: string, owner: Address, version = 0n) => {
    const tokenId = v2Id(label, version);
    const had = v2.get(`${registry}:${label}`);
    if (had) owners.delete(`${registry}:${had.tokenId}`);
    v2.set(`${registry}:${label}`, { owner, tokenId });
    own(registry, tokenId, owner);
    return { contract: registry, tokenId, standard: 3 };
  };
  return { source, state, own, owners, v1, inV2, texts, names, subregistries, parents, offchain };
}

const worker = (w: ReturnType<typeof world>, store = new EnsStore(), changed: string[] = []) =>
  ({ store, changed, worker: new EnsWorker(store, w.source, { perRound: 10, changed: (c, t) => changed.push(`${c}:${t}`) }) });

describe("the manifest", () => {
  it("is the shape ens8004.xyz served, key for key", () => {
    const m = manifestFrom("enswhois.eth", { display: "ENSWhois.eth", name: "ignored", description: "plain", "agent-context": "for agents", avatar: "https://x/a.png", "agent-endpoint[mcp]": "https://x/mcp", "agent-endpoint[web]": "https://x/" });
    expect(JSON.stringify(m)).toBe(JSON.stringify({
      schemaVersion: "0.1", name: "ENSWhois.eth", description: "for agents", image: "https://x/a.png", active: true, binding: { type: "ens", name: "enswhois.eth" },
      services: [{ name: "MCP", endpoint: "https://x/mcp", version: "v1" }, { name: "WEB", endpoint: "https://x/", version: "v1" }],
    }));
  });

  it("ignores a display that is another name, falls back down to the name itself, and reads agent-active", () => {
    expect(manifestFrom("a.eth", { display: "B.eth", name: "Alpha" }).name).toBe("Alpha");
    expect(manifestFrom("a.eth", { display: "B.eth" }).name).toBe("a.eth");
    expect(manifestFrom("a.eth", { description: "plain" }).description).toBe("plain");
    expect(manifestFrom("a.eth", { "agent-active": "false" }).active).toBe(false);
    // Unset keys are left out of the JSON, as they were.
    expect(JSON.stringify(manifestFrom("a.eth", {}))).toBe('{"schemaVersion":"0.1","name":"a.eth","active":true,"binding":{"type":"ens","name":"a.eth"},"services":[]}');
  });
});

describe("the ENS worker", () => {
  it("reads a v1 name: its name from enswhois, its manifest from its records, in one request", async () => {
    const w = world();
    const token = w.v1("alpha", ALICE, { display: "Alpha.eth", "agent-endpoint[a2a]": "https://alpha/a2a" });
    const { store, worker: ens, changed } = worker(w);
    expect(await ens.round([token])).toBe(1);
    expect(w.state.requests).toBe(1);
    const row = store.byToken(token.contract, token.tokenId)!;
    expect(row).toMatchObject({ name: "alpha.eth", version: 1, state: "ok", holder: ALICE, current: { contract: ENS_BASE_REGISTRAR, standard: 0, owner: ALICE } });
    expect(row.manifest).toMatchObject({ name: "Alpha.eth", services: [{ name: "A2A", endpoint: "https://alpha/a2a", version: "v1" }] });
    expect(changed).toEqual([`${token.contract}:${token.tokenId}`]);
    // Nothing is due again straight away.
    expect(await ens.round([token])).toBe(0);
  });

  it("says it has names waiting until they are read, and looks without reading when there's no room", async () => {
    const w = world();
    const token = w.v1("alpha", ALICE, {});
    const { store, worker: ens } = worker(w);
    // Before its first round it can't know, so it asks for room.
    expect(ens.waiting).toBe(true);
    // No room this minute: nothing is asked of the chain, and it still knows there's a name to read.
    expect(await ens.round([token], false)).toBe(0);
    expect(w.state.requests).toBe(0);
    expect(store.byToken(token.contract, token.tokenId)).toBeNull();
    expect(ens.waiting).toBe(true);
    expect(await ens.round([token])).toBe(1);
    expect(ens.waiting).toBe(false);
    // Asked for by a request: waiting again until that's read.
    ens.want(token.contract, token.tokenId);
    expect(ens.waiting).toBe(true);
    await ens.round([token]);
    expect(ens.waiting).toBe(false);
  });

  it("says a migrated v1 name is stranded, and where the name is now", async () => {
    const w = world();
    const token = w.v1("alpha", ENS_GRAVEYARD);
    const now = w.inV2(ENS_V2_ETH_REGISTRY, "alpha", BOB);
    const { store, worker: ens } = worker(w);
    await ens.round([token]);
    expect(store.byToken(token.contract, token.tokenId)).toMatchObject({
      state: "stranded", current: { contract: ENS_V2_ETH_REGISTRY, tokenId: now.tokenId.toString(), standard: 3, owner: BOB },
    });
    // The manifest goes on being served: the URI on the stranded agent still points at it.
    expect(store.byToken(token.contract, token.tokenId)!.manifest?.binding?.name).toBe("alpha.eth");
  });

  it("says a v1 name wrapped after it was bound is held by the wrapper", async () => {
    const w = world();
    const token = w.v1("alpha", ENS_NAME_WRAPPER);
    w.own(ENS_NAME_WRAPPER, BigInt(namehash("alpha.eth")), ALICE);
    const { store, worker: ens } = worker(w);
    await ens.round([token]);
    expect(store.byToken(token.contract, token.tokenId)).toMatchObject({ state: "wrapped", current: { contract: ENS_NAME_WRAPPER, standard: 1, owner: ALICE } });
  });

  it("calls a v1 token nobody holds stranded while its name lives on v2, and expired only when it doesn't", async () => {
    // A migrated name is renewed on v2 alone: its v1 expiry passes and v1 stops answering for the
    // token, in the registrar and in the wrapper alike. The name hasn't lapsed.
    const w = world();
    const registrar = w.v1("alpha", ENS_GRAVEYARD);
    const wrapper = { contract: ENS_NAME_WRAPPER, tokenId: BigInt(namehash("alpha.eth")), standard: 1 };
    w.owners.delete(`${ENS_BASE_REGISTRAR}:${registrar.tokenId}`);
    const now = w.inV2(ENS_V2_ETH_REGISTRY, "alpha", BOB);
    const { store, worker: ens } = worker(w);
    await ens.round([registrar, wrapper]);
    for (const token of [registrar, wrapper]) {
      expect(store.byToken(token.contract, token.tokenId)).toMatchObject({
        name: "alpha.eth", state: "stranded", holder: null, current: { contract: ENS_V2_ETH_REGISTRY, tokenId: now.tokenId.toString(), owner: BOB },
      });
    }
    // Nobody on v2 either: that is a lapsed name.
    const gone = w.v1("delta", ALICE);
    w.owners.delete(`${ENS_BASE_REGISTRAR}:${gone.tokenId}`);
    await ens.round([gone]);
    expect(store.byToken(gone.contract, gone.tokenId)).toMatchObject({ state: "expired", current: null });
  });

  it("reads a v2 name from the chain alone, and notices its token re-minted or lapsed", async () => {
    const w = world();
    const token = w.inV2(ENS_V2_ETH_REGISTRY, "beta", ALICE);
    w.texts.set("beta.eth", { description: "second" });
    w.state.enswhoisDown = true; // never asked for a v2 name
    const { store, worker: ens } = worker(w);
    await ens.round([token]);
    expect(store.byToken(token.contract, token.tokenId)).toMatchObject({ name: "beta.eth", version: 2, state: "ok", manifest: { description: "second" } });

    // Roles changed on the name: the old id is burned and the next minted. The holder worker sees nobody on the old one.
    const next = w.inV2(ENS_V2_ETH_REGISTRY, "beta", ALICE, 1n);
    const holder = () => ({ holder: null, at: Date.now() + 1 });
    expect(await ens.round([{ ...token, holder }])).toBe(1);
    expect(store.byToken(token.contract, token.tokenId)).toMatchObject({ state: "reminted", holder: null, current: { tokenId: next.tokenId.toString(), owner: ALICE } });

    // And a name that lapses has no owner and no current token.
    const lapsing = w.inV2(ENS_V2_ETH_REGISTRY, "gamma", BOB);
    await ens.round([lapsing]);
    w.inV2(ENS_V2_ETH_REGISTRY, "gamma", address(0)); // findOwner answers nobody
    w.owners.delete(`${ENS_V2_ETH_REGISTRY}:${lapsing.tokenId}`); // and ownerOf reverts
    ens.want(lapsing.contract, lapsing.tokenId);
    await ens.round([lapsing]);
    expect(store.byToken(lapsing.contract, lapsing.tokenId)).toMatchObject({ state: "expired", current: null });
  });

  it("believes a subregistry only when its parent's registry names it", async () => {
    const w = world();
    w.inV2(ENS_V2_ETH_REGISTRY, "beta", ALICE);
    const real = address(0x5ab), fake = address(0xfa4e);
    w.subregistries.set(`${ENS_V2_ETH_REGISTRY}:beta`, real);
    w.parents.set(real, [ENS_V2_ETH_REGISTRY, "beta"]);
    w.parents.set(fake, [ENS_V2_ETH_REGISTRY, "beta"]); // claims the same parent; the parent doesn't claim it
    const sub = w.inV2(real, "agent", BOB);
    const forged = w.inV2(fake, "agent", BOB);
    const { store, worker: ens } = worker(w);
    for (let i = 0; i < 4; i++) await ens.round([sub, forged]);
    expect(store.isEns(real)).toBe(true);
    expect(store.isEns(fake)).toBe(false);
    expect(store.byToken(sub.contract, sub.tokenId)).toMatchObject({ name: "agent.beta.eth", version: 2, state: "ok" });
    expect(store.byToken(forged.contract, forged.tokenId)).toBeNull();
    expect(ensViewOf(store, fake, forged.tokenId)).toBeNull();
  });

  it("stores nothing when the RPC doesn't answer, and tries again", async () => {
    const w = world();
    const token = w.v1("alpha", ALICE);
    const { store, worker: ens } = worker(w);
    w.state.down = true;
    expect(await ens.round([token])).toBe(0);
    expect(store.byToken(token.contract, token.tokenId)).toBeNull();
    w.state.down = false;
    expect(await ens.round([token])).toBe(1);
    expect(store.byToken(token.contract, token.tokenId)?.state).toBe("ok");
  });

  it("counts enswhois failing, and reads the name once it answers", async () => {
    const w = world();
    const token = w.v1("alpha", ALICE);
    const { store, worker: ens } = worker(w);
    w.state.enswhoisDown = true;
    await ens.round([token]);
    await ens.round([token]);
    expect(ens.enswhois.failures).toBe(2);
    expect(store.byToken(token.contract, token.tokenId)).toBeNull();
    w.state.enswhoisDown = false;
    await ens.round([token]);
    expect(ens.enswhois).toMatchObject({ failures: 0, error: null });
    expect(store.byToken(token.contract, token.tokenId)?.name).toBe("alpha.eth");
  });

  it("reads an off-chain resolver's records one by one, and re-reads a name whose records were just written", async () => {
    const w = world();
    const token = w.v1("alpha", ALICE, { description: "before" });
    w.offchain.add("alpha.eth");
    const { store, worker: ens, changed } = worker(w);
    await ens.round([token]);
    expect(store.byToken(token.contract, token.tokenId)!.manifest?.description).toBe("before");
    w.texts.set("alpha.eth", { description: "after" });
    expect(await ens.round([token])).toBe(0);
    ens.wantName("alpha.eth");
    expect(await ens.round([token])).toBe(1);
    expect(store.byToken(token.contract, token.tokenId)!.manifest?.description).toBe("after");
    expect(changed).toHaveLength(2);
  });

  it("takes requests only for tokens of ENS contracts", async () => {
    const w = world();
    const { store, worker: ens } = worker(w);
    ens.want(address(0x1234), 5n);
    ens.want(ENS_BASE_REGISTRAR, "not a number");
    expect(await ens.round([])).toBe(0);
    expect(w.state.requests).toBe(0);
    // A token nothing is bound to, asked for by its manifest's URL.
    const token = w.v1("alpha", ALICE);
    ens.want(token.contract, token.tokenId.toString());
    expect(await ens.round([])).toBe(1);
    expect(store.byName("alpha.eth")).toHaveLength(1);
  });
});

describe("memory and file", () => {
  it("answer the same, and the API serves the manifest from either", async () => {
    setFreshnessInterval(0);
    const dir = mkdtempSync(join(tmpdir(), "ens-"));
    try {
      const w = world();
      const alpha = w.v1("alpha", ENS_GRAVEYARD, { display: "Alpha.eth" });
      const alphaNow = w.inV2(ENS_V2_ETH_REGISTRY, "alpha", ALICE);
      const beta = w.inV2(ENS_V2_ETH_REGISTRY, "beta", BOB);
      const tokens = [alpha, alphaNow, beta];
      const file = new DatabaseSync(join(dir, "mainnet.sqlite"));
      const onDisk = new SqlEns(new DatabaseSync(join(dir, "mainnet.sqlite")));
      // A file the worker hasn't reached yet has no tables: that reads as nothing known.
      expect(onDisk.byToken(alpha.contract, alpha.tokenId)).toBeNull();
      const memory = worker(w).store;
      const written = worker(w, new EnsStore(file)).store;
      for (const store of [memory, written]) await new EnsWorker(store, w.source, { perRound: 10, now: () => 1_000 }).round(tokens);

      const asked = (ens: EnsRead) => ({
        tokens: tokens.map((t) => ens.byToken(t.contract, t.tokenId)),
        names: ["alpha.eth", "beta.eth", "nobody.eth"].map((n) => ens.byName(n).map((r) => r.tokenId).sort()),
        named: ens.named().map((r) => `${r.name}:${r.contract}:${r.tokenId}`),
        is: [ENS_BASE_REGISTRAR, ENS_NAME_WRAPPER, ENS_V2_ETH_REGISTRY, address(0x1234)].map((a) => ens.isEns(a)),
        views: tokens.map((t) => ensViewOf(ens, t.contract, t.tokenId)),
      });
      expect(asked(onDisk)).toEqual(asked(memory));
      expect(asked(new EnsStore(new DatabaseSync(join(dir, "mainnet.sqlite"))))).toEqual(asked(memory)); // and a restart reads it back
      expect(asked(memory).names[0]).toHaveLength(2);

      const wants: unknown[] = [];
      const api = (read: EnsRead) => [{ slug: "mainnet", ens: { read, want: (x: unknown) => wants.push(x) } } as unknown as ApiChain];
      const path = `manifest/${alpha.contract}/${alpha.tokenId}`;
      const fromFile = await handleApi(api(onDisk), path);
      expect(fromFile).toEqual(await handleApi(api(memory), path));
      expect(fromFile.status).toBe(200);
      expect(fromFile.headers?.["cache-control"]).toBe("public, s-maxage=300, stale-while-revalidate=86400");
      expect(JSON.parse(fromFile.body)).toEqual({ schemaVersion: "0.1", name: "Alpha.eth", active: true, binding: { type: "ens", name: "alpha.eth" }, services: [] });

      // ens8004.xyz's errors, and a miss asks the worker for the token.
      wants.length = 0;
      expect(await handleApi(api(onDisk), "manifest/nope/1")).toMatchObject({ status: 400, body: '{"error":"invalid contract"}' });
      expect(await handleApi(api(onDisk), `manifest/${ENS_BASE_REGISTRAR}/0x12`)).toMatchObject({ status: 400 });
      expect(await handleApi(api(onDisk), `manifest/${ENS_BASE_REGISTRAR}/77`)).toMatchObject({ status: 404, body: '{"error":"not found"}' });
      expect(wants).toEqual([{ token: [ENS_BASE_REGISTRAR, "77"] }]);
      // A chain with no ENS (a testnet's own site) knows no manifests.
      expect((await handleApi([{ slug: "sepolia" } as unknown as ApiChain], path)).status).toBe(404);
    } finally {
      setFreshnessInterval(100);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("a chain with ENS names", () => {
  it("shows the name's state on the profile and lands /agents/<name>, the same from the indexer and from its file", async () => {
    setFreshnessInterval(0);
    const ADAPTER = address(0xada);
    const dir = mkdtempSync(join(tmpdir(), "ens-chain-"));
    try {
      const path = join(dir, "mainnet.sqlite");
      const w = world();
      const token = w.v1("alpha", ENS_GRAVEYARD, { display: "Alpha.eth" });
      const now = w.inV2(ENS_V2_ETH_REGISTRY, "alpha", ALICE);
      const store = new ProjectionStore(1n, ADAPTER);
      const ubid = computeUbid(1n, ADAPTER, Standard.ERC721, token.contract, token.tokenId);
      const plain = computeUbid(1n, ADAPTER, Standard.ERC721, address(0x721), 7n);
      const register = (u: Hex, bound: Address, tokenId: bigint, block: number) =>
        store.apply({ blockNumber: BigInt(block), logIndex: 0, eventName: "CounterfactualAgentRegistered", transactionHash: `0x${block.toString(16).padStart(64, "0")}`, args: { ubid: u, boundAddress: bound, tokenId, standard: Standard.ERC721, emitter: BOB, agentURI: `https://ens8004.xyz/api/manifest/${bound}/${tokenId}`, metadata: [] } } as LogEvent);
      register(ubid, token.contract, token.tokenId, 10);
      register(plain, address(0x721), 7n, 11);

      const log = new EventLog(path, { chainId: 1n, adapter: ADAPTER, fromBlock: 1n });
      // The blocks are dated, as an indexed chain's are: lists are ordered by when things happened.
      for (const block of [10, 11]) log.connection.prepare("INSERT INTO blocks (number, hash, timestamp) VALUES (?, ?, ?)").run(block, `0x${block.toString(16).padStart(64, "0")}`, 1_700_000_000 + block);
      const ingester = { next: 1n, replay: () => 0, sync: async () => 0 };
      const runtime = new ChainRuntime({ slug: "mainnet", label: "Ethereum", store, client: {} as PublicClient, adapter: ADAPTER, ingester: ingester as never, log, enrichmentMode: "events", ensSource: w.source });
      const internals = runtime as unknown as { stopped: boolean; readEns(): Promise<void> };
      internals.stopped = false;
      await internals.readEns();
      internals.stopped = true;
      expect(w.state.requests).toBe(1); // the ENS token's one batch; the other identity cost nothing
      expect(runtime.status().jobs?.ens?.lastOkAt).not.toBeNull();
      // Its card was read from the manifest's URL, and the manifest is new: the card is due again.
      expect(runtime.advisories.dirty.cards.has(ubid)).toBe(true);
      runtime.readModel!.flush();

      const file = openChain({ slug: "mainnet", label: "Ethereum", chainId: 1n, adapter: ADAPTER }, path);
      const both = async (subpath: string) => {
        const [a, b] = [await handleApi([runtime], subpath), await handleApi([file], subpath)];
        expect(b.status, subpath).toBe(a.status);
        expect(JSON.parse(b.body), subpath).toEqual(JSON.parse(a.body));
        return { status: a.status, body: JSON.parse(a.body) };
      };
      const stranded = { name: "alpha.eth", version: 1, state: "stranded", current: { contract: ENS_V2_ETH_REGISTRY, tokenId: now.tokenId.toString(), standard: 3, owner: ALICE } };
      expect((await both(`identity/${ubid}`)).body.ens).toMatchObject(stranded);
      expect((await both(`identity/${plain}`)).body.ens).toBeNull();
      expect((await both(`identities?bound=${token.contract}`)).body.items[0].ens.state).toBe("stranded");
      for (const asked of ["alpha.eth", "alpha", "ALPHA.eth"]) {
        expect((await both(`ens/${asked}`)).body).toMatchObject({ name: "alpha.eth", chain: "mainnet", identity: ubid, current: stranded.current, tokens: [{ state: "stranded", identities: [ubid] }] });
      }
      expect((await both("ens/nobody.eth")).body).toMatchObject({ name: "nobody.eth", identity: null, tokens: [] });
      // The list of agents with names: the one profile bound to a name's token, and not the plain one.
      const listed = (await both("ens")).body;
      expect(listed).toMatchObject({ chain: "mainnet", counts: { ok: 0, orphaned: 1 }, items: [{ name: "alpha.eth", version: 1, state: "stranded", identity: { ubid } }] });
      expect(listed.items).toHaveLength(1);
      expect(listed).toMatchObject({ total: 1, offset: 0, limit: 25, counts: { stranded: 1, expired: 0 } });
      // Narrowed: by state, by the ENS the token is on, by part of the name, by whole names. The counts stay of them all.
      for (const [query, total] of [["state=ok", 0], ["state=stranded,expired", 1], ["state=nonsense", 1], ["version=1", 1], ["version=2", 0], ["q=LPH", 1], ["q=beta", 0], ["names=alpha.eth,beta.eth", 1], ["names=beta.eth", 0], ["names=", 0], ["offset=1", 1]] as const) {
        const got = (await both(`ens?${query}`)).body;
        expect([query, got.total, got.items.length]).toEqual([query, total, query === "offset=1" ? 0 : total]);
        expect(got.counts).toEqual(listed.counts);
      }
      expect(JSON.parse((await handleApi([{ slug: "sepolia" } as unknown as ApiChain], "ens")).body)).toEqual({ chain: null, items: [], total: 0, offset: 0, limit: 25, counts: { ok: 0, orphaned: 0, stranded: 0, wrapped: 0, reminted: 0, expired: 0 } });
      expect((await both("ens/a..b")).status).toBe(400);
      expect((await both(`manifest/${token.contract}/${token.tokenId}`)).body.name).toBe("Alpha.eth");
      for (const chain of [runtime, file]) {
        expect(ensLanding([chain], "alpha.eth")).toBe(`/identity/${ubid}`);
        expect(ensLanding([chain], "nobody.eth")).toBe("/create?ens=nobody.eth");
        expect(ensLanding([chain], "%")).toBeNull();
      }

      // The app says the name's records were written. From the file that is a request the indexer takes.
      expect((await handleApi([file], "ens/alpha.eth/changed")).status).toBe(202);
      const taken: EnsWant[] = [];
      takeRequests(new Requests(new DatabaseSync(requestsFile(path))), { card: () => {}, tokens: () => {}, ens: (what) => taken.push(what) });
      expect(taken).toEqual([{ name: "alpha.eth" }]);
      // A server over the file keeps an answer until the file changes: the same bytes, named, and
      // a caller who has them is told so and not sent them again.
      const server = startServer([file], 0, { keepAnswers: true });
      await new Promise((r) => server.once("listening", r));
      const at = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const manifestAt = `${at}/api/manifest/${token.contract}/${token.tokenId}`;
      const first = await fetch(`${at}/api/ens`);
      const etag = first.headers.get("etag")!;
      expect(first.status).toBe(200);
      expect(etag).toMatch(/^"[\w-]+"$/);
      expect(first.headers.get("cache-control")).toBe("public, max-age=0, s-maxage=5, stale-while-revalidate=30");
      const again = await fetch(`${at}/api/ens`, { headers: { "if-none-match": etag } });
      expect(again.status).toBe(304);
      expect(await again.text()).toBe("");
      expect((await fetch(`${at}/api/ens`, { headers: { "if-none-match": '"other"' } })).status).toBe(200);
      // An answer with its own say on caching keeps it, and an error is neither kept nor named.
      expect((await fetch(manifestAt)).headers.get("cache-control")).toBe("public, s-maxage=300, stale-while-revalidate=86400");
      expect(((await (await fetch(manifestAt)).json()) as { name: string }).name).toBe("Alpha.eth");
      expect((await fetch(`${at}/api/ens/a..b`)).headers.get("etag")).toBeNull();

      // A page is kept the same way, and comes back the same.
      mkdirSync(appDist, { recursive: true });
      writeFileSync(join(appDist, "index.html"), "<!doctype html><html><head><title>Adapterscan</title></head><body><div id=\"root\"></div></body></html>");
      const page = await (await fetch(`${at}/ens`)).text();
      rmSync(appDist, { recursive: true, force: true });
      expect(page).toContain("<title>");
      expect(await (await fetch(`${at}/ens`)).text()).toBe(page);

      // Given to the indexer, the name is read again at the next round though nothing else is due.
      w.texts.set("alpha.eth", { display: "ALPHA.eth" });
      runtime.ens!.want(taken[0]);
      internals.stopped = false;
      await internals.readEns();
      internals.stopped = true;
      expect((await both(`manifest/${token.contract}/${token.tokenId}`)).body.name).toBe("ALPHA.eth");
      // The file changed, so the server's kept answer went with it.
      expect(((await (await fetch(manifestAt)).json()) as { name: string }).name).toBe("ALPHA.eth");
      server.close();
      runtime.stop();
    } finally {
      setFreshnessInterval(100);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
