import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import type { Hex } from "viem";
import { AdvisoryStore, type CardFact } from "../src/advisories.js";

const ubid = (n: number) => `0x${n.toString(16).padStart(64, "0")}` as Hex;

/** Every shape a stored card takes: found, not found, pending, an earlier build's row, each URI lookup answered or not. */
const CARDS: [Hex, CardFact][] = [
  [ubid(1), { key: "4:a", card: { image: "https://example.com/1.png", name: "One", description: null, source: "token" }, at: 10, sources: { tokenUri: "https://example.com/1.json", agentUri: null } }],
  [ubid(2), { key: "4:b", card: null, at: 11, sources: { tokenUri: null, agentUri: null } }],
  [ubid(3), { key: "4:c", card: { image: null, name: null, description: null, source: "agent", agentMetadataPending: true }, at: 12, sources: { tokenUri: null, agentUri: "https://agent.example/card.json" }, wait: 240_000 }],
  [ubid(4), { key: "3:d", card: { image: `data:image/svg+xml,${"x".repeat(5000)}`, name: "Four", description: "d", source: "token" }, at: 13 }],
  [ubid(5), { key: "4:e", card: { image: null, name: "Five", description: null, source: "token" }, at: 14, sources: {} }],
  [ubid(6), { key: "4:f", card: { image: null, name: "Six", description: null, source: "agent" }, at: 15, sources: { agentUri: "https://agent.example/6.json" } }],
];

describe("the advisory store's cards", () => {
  it("are in the file, with what scheduling needs of each in memory - and both say what a store that holds them all says", () => {
    const db = new DatabaseSync(":memory:");
    const filed = new AdvisoryStore(db);
    const held = new AdvisoryStore(); // no file: everything in memory, as it always was
    filed.write({ cards: new Map(CARDS) });
    held.write({ cards: new Map(CARDS) });
    // A second store on the same file starts from the rows alone.
    const reopened = new AdvisoryStore(db);
    for (const store of [filed, reopened]) {
      for (const [u, fact] of CARDS) {
        expect(store.card(u), u).toEqual(held.card(u));
        expect(store.card(u), u).toEqual(fact);
        expect(store.cardMeta(u), u).toEqual(held.cardMeta(u));
        expect(store.keyOfCard(u)).toBe(fact.key);
        expect(store.cardImage(u)).toBe(fact.card?.image ?? null);
      }
      expect(store.card(ubid(99))).toBeNull();
      expect(store.cardMeta(ubid(99))).toBeNull();
      expect(store.cardImage(ubid(99))).toBeNull();
    }
    expect(reopened.cardMeta(ubid(3))).toEqual({ key: "4:c", at: 12, hasCard: true, pending: true, hasSources: true, tokenUri: true, agentUri: true, wait: 240_000 });
    expect(reopened.cardMeta(ubid(1))?.wait).toBeNull();
    expect(reopened.cardMeta(ubid(4))).toMatchObject({ hasSources: false, tokenUri: false, agentUri: false });
    expect(reopened.cardMeta(ubid(5))).toMatchObject({ hasSources: true, tokenUri: false, agentUri: false });
    expect(reopened.cardMeta(ubid(6))).toMatchObject({ hasSources: true, tokenUri: false, agentUri: true });
    expect(reopened.cardMeta(ubid(2))).toMatchObject({ hasCard: false, pending: false });
  });

  it("answers with a card's replacement as soon as it is written, and keeps only the few read lately", () => {
    const db = new DatabaseSync(":memory:");
    const store = new AdvisoryStore(db);
    store.write({ cards: new Map(CARDS) });
    expect(store.card(ubid(1))?.card?.name).toBe("One");
    store.write({ cards: new Map([[ubid(1), { key: "4:a2", card: { image: null, name: "Uno", description: null, source: "token" }, at: 20, sources: { tokenUri: "x", agentUri: null } }]]) });
    expect(store.card(ubid(1))?.card?.name).toBe("Uno");
    expect(store.keyOfCard(ubid(1))).toBe("4:a2");
    // Thousands more than it keeps: every one is still answered, from the file.
    const many = new Map(Array.from({ length: 3000 }, (_, i) => [ubid(1000 + i), { key: `k${i}`, card: { image: null, name: `N${i}`, description: null, source: "token" as const }, at: i }] as [Hex, CardFact]));
    store.write({ cards: many });
    expect((store as unknown as { recent: Map<Hex, CardFact> }).recent.size).toBeLessThanOrEqual(2000);
    expect(store.card(ubid(1000))?.card?.name).toBe("N0");
    expect(store.card(ubid(3999))?.card?.name).toBe("N2999");
    expect(store.card(ubid(1))?.card?.name).toBe("Uno");
  });
  it("keeps holders in the file too, and answers the same as a store that holds them", () => {
    const db = new DatabaseSync(":memory:");
    const filed = new AdvisoryStore(db);
    const held = new AdvisoryStore();
    const holders = new Map([
      [ubid(1), { holder: "0x00000000000000000000000000000000000000a1" as const, ownerless: false, at: 5 }],
      [ubid(2), { holder: null, ownerless: true, at: 6 }],
      [ubid(3), { holder: null, ownerless: null, at: 7 }],
    ]);
    expect(filed.holder(ubid(1))).toBeNull(); // asked before there is one: remembered as none, until one is written
    filed.write({ holders });
    held.write({ holders });
    const reopened = new AdvisoryStore(db);
    for (const store of [filed, reopened]) {
      for (const u of [ubid(1), ubid(2), ubid(3), ubid(9)]) expect(store.holder(u), u).toEqual(held.holder(u));
      expect(store.holderCount).toBe(3);
      expect([...store.heldUbids()].sort()).toEqual([...held.heldUbids()].sort());
    }
    filed.write({ holders: new Map([[ubid(1), { holder: "0x00000000000000000000000000000000000000b2" as const, ownerless: false, at: 9 }], [ubid(4), { holder: null, ownerless: null, at: 9 }]]) });
    expect(filed.holder(ubid(1))?.holder).toBe("0x00000000000000000000000000000000000000b2");
    expect(filed.holderCount).toBe(4);
  });
});
