import { describe, expect, it } from "vitest";
import type { Address, Hex, PublicClient } from "viem";
import { ProjectionStore, type LogEvent } from "../src/projection.js";
import { addressView, attestationView, listAttestations, listIdentities, search, viewOf, VIEW_ADDRESSES, type ChainScope } from "../src/queries.js";
import { AttestationType, computeAttestationId, computeUbid, Standard } from "../src/ubid.js";
import { ViewCache } from "../src/views.js";

const CHAIN = 31337n;
const ADAPTER = "0x9fe46736679d2d9a65f0992f2272de9f3c7fa6e0" as Address;
const PUNKS = "0xcf7ed3acca5a467e9e704c703e8d87f634fb0fc9" as Address;
const ALICE = "0x70997970c51812dc3a010c7d01b50e0d17dc79c8" as Address;
const BOB = "0x3c44cdddb6a900fa2b585dd299e03d12fa4293bc" as Address;
const UBID7 = computeUbid(CHAIN, ADAPTER, Standard.ERC721, PUNKS, 7n);
const UBID9 = computeUbid(CHAIN, ADAPTER, Standard.ERC721, PUNKS, 9n);
const UBID_BOB = computeUbid(CHAIN, ADAPTER, Standard.ACCOUNT, BOB, 0n);
const ZERO32 = `0x${"00".repeat(32)}` as Hex;

const ev = (block: number, eventName: string, args: Record<string, unknown>): LogEvent => ({ blockNumber: BigInt(block), logIndex: 0, eventName, args });
const registered = (block: number, ubid: Hex, standard: number, boundAddress: Address, tokenId: bigint, emitter: Address, metadata: { metadataKey: string; metadataValue: Hex }[] = []) =>
  ev(block, "CounterfactualAgentRegistered", { ubid, boundAddress, tokenId, standard, emitter, agentURI: null, metadata });
const starred = (block: number, attester: Address, ubid: Hex, data: Hex = "0x01") => {
  const attestationId = computeAttestationId(CHAIN, ADAPTER, attester, ubid, AttestationType.STAR, BigInt(block), ZERO32, data);
  return { ...ev(block, "Attested", { attester, attestationType: AttestationType.STAR, ubid, attestationId, variant: ZERO32, data }), transactionHash: `0x${block.toString(16).padStart(64, "0")}` as Hex, attestationId };
};

/** A chain that knows PunkBot holds #7 and the collection's name. */
function world() {
  const store = new ProjectionStore(CHAIN, ADAPTER);
  store.apply(registered(1, UBID7, Standard.ERC721, PUNKS, 7n, ALICE, [{ metadataKey: "name", metadataValue: ("0x" + Buffer.from("PunkBot").toString("hex")) as Hex }]));
  store.apply(registered(2, UBID_BOB, Standard.ACCOUNT, BOB, 0n, BOB));
  store.apply(registered(3, UBID9, Standard.ERC721, PUNKS, 9n, PUNKS));
  store.apply(starred(4, BOB, UBID7));
  const client = {
    readContract: async ({ address, functionName, args }: { address: Address; functionName: string; args?: unknown[] }) => {
      if (functionName === "ownerOf") return args?.[0] === 7n ? ALICE : "0x0000000000000000000000000000000000000000";
      if (functionName === "name") return address === PUNKS ? "DemoPunks" : null; // only the collection has a name
      throw new Error(`unexpected ${functionName}`);
    },
    getCode: async () => "0x",
    getStorageAt: async () => undefined,
  } as unknown as PublicClient;
  const views = new ViewCache(store, client);
  const chains: ChainScope[] = [{ slug: "local", label: "Local devnet", store, views, timeOf: () => null }];
  return { store, views, chains };
}
const params = (o: Record<string, string>) => new URLSearchParams(o);

describe("queries", () => {
  it("searches a collection by name, token ID and ERC-8004 ID before pagination", () => {
    const { store, chains } = world();
    store.apply(ev(5, "AgentBound", { agentId: 9001n, standard: Standard.ERC721, boundAddress: PUNKS, tokenId: 7n, registeredBy: ALICE }));
    for (const q of ["punkbot", "7", "#7", "9001", "#9001"]) {
      const found = listIdentities(chains, params({ bound: PUNKS, standard: "ERC721", q, limit: "1" }));
      expect(found.total).toBe(1);
      expect(found.items[0].ubid).toBe(UBID7);
    }
    expect(listIdentities(chains, params({ bound: PUNKS, q: "9" })).items.map((i) => i.ubid)).toEqual([UBID9]);
    expect(listIdentities(chains, params({ bound: BOB, q: "punkbot" })).total).toBe(0);
  });

  it("adds block dates to identities, feedback and statement details without mutating projection order", () => {
    const { store, chains } = world();
    chains[0].timeOf = (order) => 1_700_000_000 + Number(order.blockNumber);
    const id = viewOf(chains[0], store.identities.get(UBID7)!);
    expect(id.created.timestamp).toBe(1_700_000_001);
    expect(store.identities.get(UBID7)!.created).toEqual({ blockNumber: 1n, logIndex: 0 });
    const a = [...store.attestations.values()][0];
    expect(attestationView(chains, a.attestationId)!.order.timestamp).toBe(1_700_000_004);
  });

  it("finds counterfactual registrations after minting and separates unresolved references", () => {
    const { store, chains } = world();
    chains[0].timeOf = (order) => Number(order.blockNumber) * 100;
    store.apply(ev(5, "AgentBound", { agentId: 7n, standard: Standard.ERC721, boundAddress: PUNKS, tokenId: 7n, registeredBy: ALICE }));
    expect(listIdentities(chains, params({ registration: "claimed", from: "100", to: "200" })).items.map((i) => i.ubid)).toEqual([UBID7]);
    expect(listIdentities(chains, params({ registration: "counterfactual" })).items.some((i) => i.ubid === UBID7)).toBe(false);
    const unknown = `0x${"ab".repeat(32)}` as Hex;
    store.apply(starred(6, ALICE, unknown));
    expect(listAttestations(chains, params({ resolution: "unresolved", from: "500", to: "700" })).items.map((a) => a.ubid)).toEqual([unknown]);
    expect(listIdentities(chains, params({})).total).toBe(3); // feedback doesn't register an identity
  });

  it("pages identities newest first, with filters", async () => {
    const { store, views, chains } = world();
    const all = listIdentities(chains, params({ limit: "10" }));
    expect(all.total).toBe(3);
    expect(all.items.map((i) => i.ubid)).toEqual([UBID9, UBID_BOB, UBID7]);
    const second = listIdentities(chains, params({ limit: "1", offset: "1" }));
    expect(second.items.map((i) => i.ubid)).toEqual([UBID_BOB]);
    expect(listIdentities(chains, params({ standard: "ACCOUNT" })).items.map((i) => i.ubid)).toEqual([UBID_BOB]);
    expect(listIdentities(chains, params({ bound: PUNKS, tokenId: "7" })).items.map((i) => i.ubid)).toEqual([UBID7]);
    expect(listIdentities(chains, params({ q: "punkbot" })).items.map((i) => i.ubid)).toEqual([UBID7]);
    await views.refresh(store.identities.get(UBID9)!);
    expect(listIdentities(chains, params({ q: "demopunks" })).total).toBe(2); // the name is the collection's: reading it for #9 names #7 too
  });

  it("search: addresses lead, then identities with why they matched", async () => {
    const { store, views, chains } = world();
    for (const id of store.identities.values()) await views.refresh(id);
    const byName = search(chains, "punk");
    expect(byName.map((h) => (h.kind === "identity" ? h.identity.ubid : h.address)).sort()).toEqual([UBID7, UBID9].sort()); // "PunkBot" and "DemoPunks #9"
    const bob = search(chains, BOB);
    expect(bob[0]).toEqual({ kind: "address", address: BOB });
    expect(bob[1]).toMatchObject({ kind: "identity", note: "this address is the agent", tone: "ok" });
    const alice = search(chains, ALICE.slice(0, 10));
    expect(alice[0]).toEqual({ kind: "address", address: ALICE }); // a known holder
    expect(alice[1]).toMatchObject({ kind: "identity", note: "holds the token" });
    expect(search(chains, UBID7.slice(0, 12))[0]).toMatchObject({ kind: "identity", note: "UBID" });
    expect(search(chains, "")).toEqual([]);
  });

  it("an address: what it is, holds, and has said", async () => {
    const { store, views, chains } = world();
    for (const id of store.identities.values()) await views.refresh(id);
    const bob = addressView(chains, BOB.toUpperCase().replace("0X", "0x"));
    expect(bob.self?.ubid).toBe(UBID_BOB);
    expect(bob.operates).toBeNull();
    expect(bob.statements).toHaveLength(1);
    expect(bob.statements[0].target?.ubid).toBe(UBID7);
    expect(bob.statements[0].typeName).toBe("STAR");
    const alice = addressView(chains, ALICE);
    expect(alice.self).toBeNull();
    expect(alice.holds.map((i) => i.ubid)).toEqual([UBID7]);
    const punks = addressView(chains, PUNKS);
    expect(punks.boundHereTotal).toBe(2);
  });

  it("an address with hundreds of holdings and statements answers with a first page of each, how many there are, and where the rest is", () => {
    const { store, views, chains } = world();
    const CAROL = "0x90f79bf6eb2c4f870365e785982e1f101e93b906" as Address;
    // Carol holds 60 bound tokens and has starred each of them.
    const held: Hex[] = [];
    for (let t = 100; t < 160; t++) {
      const ubid = computeUbid(CHAIN, ADAPTER, Standard.ERC721, PUNKS, BigInt(t));
      held.push(ubid);
      store.apply(registered(t, ubid, Standard.ERC721, PUNKS, BigInt(t), ALICE));
    }
    held.forEach((ubid, i) => store.apply(starred(1000 + i, CAROL, ubid)));
    views.advisories.write({ holders: new Map(held.map((u) => [u, { holder: CAROL, ownerless: false, at: 1 }])) });

    const carol = addressView(chains, CAROL);
    expect(carol.holdsTotal).toBe(60);
    expect(carol.holds).toHaveLength(25);
    expect(carol.holds[0].ubid).toBe(held.at(-1)); // newest first
    expect(carol.statementsTotal).toBe(60);
    expect(carol.statements).toHaveLength(25);
    expect(carol.namedByTotal).toBe(0);
    expect(carol.chains).toEqual(["local"]);

    // The rest, where lists are paged.
    const next = listIdentities(chains, params({ holder: CAROL, limit: "25", offset: "25" }));
    expect(next.total).toBe(60);
    expect(next.items[0].ubid).toBe(held.at(-26));
    expect(listIdentities(chains, params({ holder: CAROL, limit: "25", offset: "50" })).items).toHaveLength(10);
    expect(listAttestations(chains, params({ attester: CAROL, limit: "25", offset: "50" })).items).toHaveLength(10);
    // An address is not said to hold its own account record: that is what it is.
    expect(listIdentities(chains, params({ holder: BOB })).total).toBe(0);
  });

  it("an identity's reputation lists are cut to a length, with exact counts, and say what one viewer has said", () => {
    const { store, chains } = world();
    const fan = (n: number) => `0x${(0xf000 + n).toString(16).padStart(40, "0")}` as Address;
    for (let n = 0; n < 700; n++) store.apply(starred(10 + n, fan(n), UBID7));
    const id = store.identities.get(UBID7)!;

    const row = viewOf(chains[0], id);
    expect(row.reputation.stars).toBe(701); // Bob's, and the 700
    expect(row.reputation.starredBy).toHaveLength(10);

    const full = viewOf(chains[0], id, {});
    expect(full.reputation.stars).toBe(701);
    expect(full.reputation.starredBy).toHaveLength(VIEW_ADDRESSES);
    expect(full.reputation.viewer).toBeUndefined();
    expect(full.reputation).toMatchObject({ ratingCount: 0, reviewCount: 0, interactionCount: 0 });

    // The first fan is past the end of the list, and the answer for them is still right.
    expect(full.reputation.starredBy).not.toContain(fan(0));
    expect(viewOf(chains[0], id, { viewer: fan(0) }).reputation.viewer).toEqual({ address: fan(0), starred: true, rating: null, confirmed: false });
    expect(viewOf(chains[0], id, { viewer: ALICE }).reputation.viewer?.starred).toBe(false);
  });

  it("pages statements with their targets and filters", () => {
    const { store, views, chains } = world();
    const page = listAttestations(chains, params({ limit: "5" }));
    expect(page.total).toBe(1);
    expect(page.items[0].target?.ubid).toBe(UBID7);
    expect(listAttestations(chains, params({ type: "RATING" })).total).toBe(0);
    expect(listAttestations(chains, params({ standard: "ERC721" })).total).toBe(1);
    expect(listAttestations(chains, params({ attester: ALICE })).total).toBe(0);
  });

  it("one statement in full: its target, its transaction, what replaced or revoked it, and its preimage", () => {
    const { store, views, chains } = world();
    const first = [...store.attestations.keys()][0];
    const v = attestationView(chains, first)!;
    expect(v.target?.ubid).toBe(UBID7);
    expect(v.typeName).toBe("STAR");
    expect(v.revoked).toBe(false);
    expect(v.supersededBy).toBeNull();
    expect(v.transactionHash).toBe(`0x${(4).toString(16).padStart(64, "0")}`);
    expect(v.preimage).toMatchObject({ chainId: CHAIN, adapter: ADAPTER, attester: BOB, ubid: UBID7, attestationType: AttestationType.STAR, blockNumber: 4n, variant: ZERO32, data: "0x01" });
    expect(attestationView(chains, `0x${"ab".repeat(32)}` as Hex)).toBeNull();

    // Bob stars again later (value 0): the first star is replaced, not revoked
    const second = starred(5, BOB, UBID7, "0x00");
    store.apply(second);
    expect(attestationView(chains, first)!.supersededBy).toEqual({ attestationId: second.attestationId, order: { blockNumber: 5n, logIndex: 0, timestamp: null } });
    expect(attestationView(chains, second.attestationId)!.supersededBy).toBeNull();

    // then revokes the second: revoked wins over replaced, and the revocation is on the record
    store.apply({ ...ev(6, "AttestationRevoked", { attestationId: second.attestationId, revoker: BOB }), transactionHash: `0x${"06".repeat(32)}` as Hex });
    const revoked = attestationView(chains, second.attestationId)!;
    expect(revoked.revoked).toBe(true);
    expect(revoked.revocation).toEqual({ revoker: BOB, order: { blockNumber: 6n, logIndex: 0, timestamp: null }, transactionHash: `0x${"06".repeat(32)}` });
    expect(revoked.supersededBy).toBeNull();
    // with the second gone, the first stands again
    expect(attestationView(chains, first)!.supersededBy).toBeNull();
  });
});
