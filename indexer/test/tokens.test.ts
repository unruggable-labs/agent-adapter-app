import { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, it } from "vitest";
import type { Address, PublicClient } from "viem";
import { ProjectionStore, type LogEvent } from "../src/projection.js";
import { listCollectionTokens, type ChainScope } from "../src/queries.js";
import { TokenInventory } from "../src/tokens.js";
import { computeUbid, Standard } from "../src/ubid.js";
import { ViewCache } from "../src/views.js";

const CHAIN = 31337n;
const ADAPTER = "0x9fe46736679d2d9a65f0992f2272de9f3c7fa6e0" as Address;
const PUNKS = "0xcf7ed3acca5a467e9e704c703e8d87f634fb0fc9" as Address;
const ALICE = "0x70997970c51812dc3a010c7d01b50e0d17dc79c8" as Address;
const BOB = "0x3c44cdddb6a900fa2b585dd299e03d12fa4293bc" as Address;
const ZERO = "0x0000000000000000000000000000000000000000" as Address;

function registered(block: number, bound: Address, tokenId: bigint): LogEvent {
  return {
    blockNumber: BigInt(block), logIndex: 0, eventName: "CounterfactualAgentRegistered",
    args: { ubid: computeUbid(CHAIN, ADAPTER, Standard.ERC721, bound, tokenId), boundAddress: bound, tokenId, standard: Standard.ERC721, emitter: ALICE, agentURI: null, metadata: [] },
  };
}

type Contract = { owners: Map<bigint, Address>; enumerable?: boolean; supply?: bigint | null };

/** A chain with Multicall3 whose contracts answer from maps. `down` makes the RPC fail to ask. */
function fakeChain(contracts: Record<string, Contract>) {
  const state = { calls: 0, down: false };
  const client = {
    chain: { contracts: { multicall3: { address: "0xca11bde05977b3631167028862be2a173976ca11" } } },
    multicall: async ({ contracts: calls }: { contracts: { address: Address; functionName: string; args?: unknown[] }[] }) => {
      state.calls++;
      if (state.down) throw new Error("HTTP request failed.");
      return calls.map((call) => {
        const c = contracts[call.address];
        const ok = (result: unknown) => ({ status: "success", result });
        // A revert, as the inventory tells one from an RPC failure, is checked with viem's error
        // classes; the fake answers a zero owner instead, which reads the same: no token.
        if (call.functionName === "supportsInterface") return ok(!!c.enumerable);
        if (call.functionName === "totalSupply") return c.supply === null ? ok(null) : ok(c.supply ?? BigInt(c.owners.size));
        if (call.functionName === "tokenByIndex") return ok([...c.owners.keys()][Number(call.args![0])]);
        if (call.functionName === "ownerOf") return ok(c.owners.get(call.args![0] as bigint) ?? ZERO);
        return ok("");
      });
    },
  } as unknown as PublicClient;
  return { client, state };
}

function setup(contract: Contract, opts: ConstructorParameters<typeof TokenInventory>[3] = {}) {
  const store = new ProjectionStore(CHAIN, ADAPTER);
  store.apply(registered(1, PUNKS, 2n));
  const { client, state } = fakeChain({ [PUNKS]: contract });
  // Each test runs twice: the lists held in memory (no file: a test, the demo), and kept in a file as a chain's are.
  const inv = new TokenInventory(store, client, FILED ? new DatabaseSync(":memory:") : null, { batch: 4, ...opts });
  return { store, inv, state, client };
}

const owners = (entries: [bigint, Address][]) => new Map(entries);

let FILED = false;

describe.each([["held in memory", false], ["kept in a file", true]])("token inventory, %s", (_how, filed) => {
  beforeEach(() => { FILED = filed; });

  it("lists a collection whose ids count up, stopping once it has found the supply", async () => {
    const { inv, state } = setup({ owners: owners([[1n, ALICE], [2n, BOB], [3n, ALICE], [4n, BOB], [5n, ALICE]]) });
    expect(inv.listing(PUNKS)).toBeNull();
    await inv.work(100);
    expect(inv.listing(PUNKS)).toEqual({ state: "listed", tokens: 5 });
    expect(inv.ids(PUNKS)).toEqual([1n, 2n, 3n, 4n, 5n]);
    expect(inv.token(PUNKS, 2n)?.holder).toBe(BOB);
    // The kind of contract, then ids 0-3 and 4-7: three calls, and nothing more on the next round.
    expect(state.calls).toBe(3);
    await inv.work(100);
    expect(state.calls).toBe(3);
  });

  it("asks an enumerable collection for its ids, whatever they are", async () => {
    const { inv } = setup({ enumerable: true, owners: owners([[900n, ALICE], [17n, BOB], [40_000n, ALICE]]) });
    await inv.work(100);
    expect(inv.listing(PUNKS)).toEqual({ state: "listed", tokens: 3 });
    expect(inv.ids(PUNKS)).toEqual([17n, 900n, 40_000n]);
  });

  it("says so when the ids don't count up and can't be asked for", async () => {
    const { inv } = setup({ owners: owners([[123_456_789n, ALICE]]), supply: 1n });
    await inv.work(100);
    expect(inv.listing(PUNKS)).toEqual({ state: "unlisted", tokens: 0 });
  });

  it("does not list a collection over the size it lists", async () => {
    const { inv, state } = setup({ owners: owners([[1n, ALICE]]), supply: 1_000_000n });
    await inv.work(100);
    expect(inv.listing(PUNKS)).toEqual({ state: "toobig", tokens: 0 });
    expect(state.calls).toBe(1);
  });

  it("stops within its allowance and carries on from there", async () => {
    const { inv, state } = setup({ owners: owners(Array.from({ length: 10 }, (_, i) => [BigInt(i + 1), ALICE] as [bigint, Address])) });
    await inv.work(2);
    expect(state.calls).toBe(2);
    expect(inv.listing(PUNKS)).toEqual({ state: "listing", tokens: 3 });
    await inv.work(100);
    expect(inv.listing(PUNKS)).toEqual({ state: "listed", tokens: 10 });
  });

  it("keeps its place when the RPC stops answering", async () => {
    const { inv, state } = setup({ owners: owners([[1n, ALICE], [2n, BOB], [3n, ALICE], [4n, BOB], [5n, ALICE]]) });
    await inv.work(2);
    state.down = true;
    await inv.work(100);
    expect(inv.listing(PUNKS)).toEqual({ state: "listing", tokens: 3 });
    state.down = false;
    await inv.work(100);
    expect(inv.listing(PUNKS)).toEqual({ state: "listed", tokens: 5 });
  });

  it("follows the watcher's transfers: a new holder, a mint, a burn", async () => {
    const { inv } = setup({ owners: owners([[1n, ALICE], [2n, BOB]]) });
    await inv.work(100);
    inv.transfer(PUNKS, 1n, BOB);
    inv.transfer(PUNKS, 3n, ALICE);
    inv.transfer(PUNKS, 2n, ZERO);
    expect(inv.ids(PUNKS)).toEqual([1n, 3n]);
    expect(inv.token(PUNKS, 1n)?.holder).toBe(BOB);
  });

  it("reads a listed collection again after a week, or at once when the watcher skipped ahead, and drops what is gone", async () => {
    const contract = { owners: owners([[1n, ALICE], [2n, BOB], [3n, ALICE]]) };
    const { inv, state } = setup(contract);
    await inv.work(100, 1_000);
    const after = state.calls;
    await inv.work(100, 2_000);
    expect(state.calls).toBe(after);
    contract.owners.delete(3n);
    contract.owners.set(1n, BOB);
    inv.gap();
    await inv.work(100, 3_000);
    expect(inv.listing(PUNKS)).toEqual({ state: "listed", tokens: 2 });
    expect(inv.token(PUNKS, 1n)?.holder).toBe(BOB);
    contract.owners.set(4n, ALICE);
    await inv.work(100, 3_000 + 7 * 24 * 60 * 60_000);
    expect(inv.ids(PUNKS)).toEqual([1n, 2n, 4n]);
  });

  it("answers a page of tokens with the record bound to each, filtered by holder and by bound", async () => {
    const { inv, store, client } = setup({ owners: owners([[1n, ALICE], [2n, BOB], [3n, ALICE]]) }, { canReadRpc: () => false });
    const c: ChainScope = { slug: "local", label: "Local devnet", store, views: new ViewCache(store, client), tokens: inv, timeOf: () => null };
    expect(listCollectionTokens(c, PUNKS, new URLSearchParams()).listing).toBeNull();
    inv.opts.canReadRpc = () => true;
    await inv.work(100);
    inv.opts.canReadRpc = () => false; // no metadata reads in this test
    const all = listCollectionTokens(c, PUNKS, new URLSearchParams());
    expect(all.total).toBe(3);
    expect(all.items.map((t) => [t.tokenId, t.holder, t.identity?.ubid ?? null])).toEqual([
      ["1", ALICE, null],
      ["2", BOB, computeUbid(CHAIN, ADAPTER, Standard.ERC721, PUNKS, 2n)],
      ["3", ALICE, null],
    ]);
    expect(listCollectionTokens(c, PUNKS, new URLSearchParams({ holder: ALICE })).items.map((t) => t.tokenId)).toEqual(["1", "3"]);
    expect(listCollectionTokens(c, PUNKS, new URLSearchParams({ bound: "no", q: "3" })).items.map((t) => t.tokenId)).toEqual(["3"]);
    expect(listCollectionTokens(c, PUNKS, new URLSearchParams({ bound: "yes" })).items.map((t) => t.tokenId)).toEqual(["2"]);
    // By stars: the token with a record leads, even with none yet; the unbound follow in id order.
    expect(listCollectionTokens(c, PUNKS, new URLSearchParams({ sort: "stars" })).items.map((t) => t.tokenId)).toEqual(["2", "1", "3"]);
  });
  it("stops listing a contract whose transfers show more tokens than the limit, and drops such a list found on disk", async () => {
    // No supply, so it is listed by trying ids - then the watcher's transfers keep adding tokens.
    const { inv, store, client } = setup({ owners: owners([[0n, ALICE], [1n, ALICE], [2n, BOB]]), supply: null }, { maxTokens: 5 });
    for (let i = 0; i < 20 && inv.listing(PUNKS)?.state !== "listed"; i++) await inv.work(10);
    expect(inv.listing(PUNKS)).toEqual({ state: "listed", tokens: 3 });
    for (let id = 100n; id < 110n; id++) inv.transfer(PUNKS, id, BOB);
    expect(inv.listing(PUNKS)).toEqual({ state: "toobig", tokens: 0 });

    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(":memory:");
    new TokenInventory(store, client, db, { maxTokens: 5 });
    db.prepare("INSERT INTO token_listings (address, state, method, supply, listed_at, checked_at) VALUES (?, 'listed', 'sequential', NULL, 1, 1)").run(PUNKS);
    for (let id = 0; id < 9; id++) db.prepare("INSERT INTO collection_tokens (address, token_id, holder) VALUES (?, ?, ?)").run(PUNKS, String(id), ALICE);
    const again = new TokenInventory(store, client, db, { maxTokens: 5 });
    expect(again.listing(PUNKS)).toEqual({ state: "toobig", tokens: 0 });
    expect((db.prepare("SELECT COUNT(*) AS n FROM collection_tokens").get() as { n: number }).n).toBe(0);
  });
  it("doesn't take the tokens that happened to move for the list of a contract whose ids don't count up", async () => {
    // Ids that are hashes: nothing at 0, 1, 2…, and no supply to go by. Transfers name a few while the listing runs.
    const { inv } = setup({ owners: owners([[987_654_321n, ALICE], [123_456_789n, BOB]]), supply: null });
    await inv.work(1); // what kind of contract it is: now listing, by trying ids
    expect(inv.listing(PUNKS)?.state).toBe("listing");
    inv.transfer(PUNKS, 987_654_321n, BOB);
    inv.transfer(PUNKS, 123_456_789n, ALICE);
    for (let i = 0; i < 20 && inv.listing(PUNKS)?.state === "listing"; i++) await inv.work(10);
    expect(inv.listing(PUNKS)).toEqual({ state: "unlisted", tokens: 0 });
    // And once unlisted, a transfer adds nothing.
    inv.transfer(PUNKS, 555n, BOB);
    expect(inv.listing(PUNKS)).toEqual({ state: "unlisted", tokens: 0 });
  });
});

describe("the token limit", () => {
  it("looks again at once at a collection found too big under a lower limit", async () => {
    const store = new ProjectionStore(CHAIN, ADAPTER);
    store.apply(registered(1, PUNKS, 2n));
    const big = owners(Array.from({ length: 9 }, (_, i) => [BigInt(i), ALICE] as [bigint, Address]));
    const { client } = fakeChain({ [PUNKS]: { owners: big } });
    const db = new DatabaseSync(":memory:");
    const small = new TokenInventory(store, client, db, { batch: 4, maxTokens: 5 });
    const now = Date.now();
    await small.work(10, now);
    expect(small.listing(PUNKS)).toEqual({ state: "toobig", tokens: 0 });
    // The same limit a moment later: not looked at again for a week.
    const same = new TokenInventory(store, client, db, { batch: 4, maxTokens: 5 });
    await same.work(10, now + 1);
    expect(same.listing(PUNKS)?.state).toBe("toobig");
    // A higher limit: looked at again now, and listed.
    const raised = new TokenInventory(store, client, db, { batch: 4, maxTokens: 20 });
    for (let i = 0; i < 20 && raised.listing(PUNKS)?.state !== "listed"; i++) await raised.work(10, now + 2);
    expect(raised.listing(PUNKS)).toEqual({ state: "listed", tokens: 9 });
  });
});
