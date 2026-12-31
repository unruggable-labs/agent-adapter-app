import { describe, expect, it, vi } from "vitest";
import { ContractFunctionRevertedError, HttpRequestError, type PublicClient } from "viem";
import { parseCollection } from "../src/collection.js";
import { cardKey, compactSource, resolveCard, resolveCardDetails } from "../src/images.js";
import type { IdentityState } from "../src/projection.js";
import { Standard } from "../src/ubid.js";

/** A client whose reads are scripted per function name; unknown reads revert. */
function client(reads: Record<string, (args: readonly unknown[]) => string>): PublicClient {
  return {
    readContract: async ({ functionName, args }: { functionName: string; args: readonly unknown[] }) => {
      const fn = reads[functionName];
      if (!fn) throw new ContractFunctionRevertedError({ abi: [], functionName });
      return fn(args);
    },
  } as unknown as PublicClient;
}

let n = 0;
function identity(over: Partial<IdentityState>): IdentityState {
  return {
    ubid: `0x${(++n).toString(16).padStart(64, "0")}`,
    standard: Standard.ERC721,
    boundAddress: `0x${(n + 0x1000).toString(16).padStart(40, "0")}`,
    tokenId: 7n,
    agentURI: null,
    agentIds: [],
    metadata: new Map(),
    ...over,
  } as IdentityState;
}

const json = (doc: unknown) => `data:application/json;base64,${Buffer.from(JSON.stringify(doc)).toString("base64")}`;

/** The image the worker would store for this record. */
async function resolved(c: PublicClient, id: IdentityState) {
  return (await resolveCard(c, id))?.image ?? null;
}

describe("identity images", () => {
  it("retries HTTP metadata from cached URIs without any more RPC lookups", async () => {
    const registry = "0x8004a169fb4a3325136eb29fa0ceb6d2e539a432";
    let reads = 0;
    let available = false;
    const c = { readContract: async ({ address }: { address: string }) => { reads++; return address === registry ? "https://agent.example/card.json" : "https://token.example/7.json"; } } as unknown as PublicClient;
    vi.stubGlobal("fetch", async (url: string) => {
      if (url.includes("agent.example") && !available) throw new Error("temporary document outage");
      return new Response(JSON.stringify({ name: url.includes("agent.example") ? "Zori" : "Token #7", image: "https://example.com/image.png" }));
    });
    try {
      const id = identity({ agentIds: [42n] });
      const first = await resolveCardDetails(c, id, registry);
      expect(first.card?.agentMetadataPending).toBe(true);
      expect(reads).toBe(2);
      available = true;
      const second = await resolveCardDetails(c, id, null, false, first.sources);
      expect(second.card?.agentName).toBe("Zori");
      expect(second.card?.agentMetadataPending).toBeUndefined();
      expect(reads).toBe(2);
    } finally { vi.unstubAllGlobals(); }
  });

  it("stores a long on-chain document cut down to what a card reads, and reads the same card from it with no RPC", async () => {
    // A contract that makes its metadata on-chain: the address is the document, animation and all.
    const doc = { name: "Brd #7", description: "A bird.", image: `data:image/svg+xml;base64,${"A".repeat(3000)}`, animation_url: `data:text/html;base64,${"B".repeat(280_000)}`, attributes: [{ trait_type: "Soul", value: "Demon" }] };
    const uri = json(doc);
    const id = identity({});
    const calls: string[] = [];
    const chain = client({ tokenURI: () => (calls.push("tokenURI"), uri) });
    const first = await resolveCardDetails(chain, id, null);
    expect(first.card).toMatchObject({ name: "Brd #7", description: "A bird.", image: doc.image, source: "token" });
    const stored = first.sources.tokenUri!;
    expect(uri.length).toBeGreaterThan(370_000);
    expect(stored.length).toBeLessThan(5_000);
    expect(stored).toBe(compactSource(uri));
    expect(compactSource(stored)).toBe(stored); // and cut down once is cut down
    // The next read is from the stored address alone, and is the same card.
    const again = await resolveCardDetails(chain, id, null, false, first.sources);
    expect(again.card).toEqual(first.card);
    expect(again.sources).toEqual(first.sources);
    expect(calls).toEqual(["tokenURI"]);
    // What isn't a long data: document is kept as it is: a web address, a short document, one that can't be read.
    for (const kept of ["https://example.com/7.json", json({ name: "Short" }), `data:application/json,${"{".repeat(5000)}`, `ipfs://${"b".repeat(5000)}`]) expect(compactSource(kept)).toBe(kept);
  });

  it("takes an ERC-721 token's metadata image and serves ipfs through our own route", async () => {
    const c = client({ tokenURI: () => json({ name: "Punk", image: "ipfs://bafyfoo/7.png" }) });
    expect(await resolved(c, identity({}))).toBe("/ipfs/bafyfoo/7.png");
  });

  it("fills the ERC-1155 {id} slot with the 64-hex token id", async () => {
    const c = client({ uri: () => 'data:application/json,{"image":"https://cdn.example/{id}.png"}' });
    const img = await resolved(c, identity({ standard: Standard.ERC1155, tokenId: 255n }));
    expect(img).toBe(`https://cdn.example/${"ff".padStart(64, "0")}.png`);
  });

  it("falls back to the agent card's image when the token has none", async () => {
    const c = client({ tokenURI: () => "" });
    const img = await resolved(c, identity({ agentURI: json({ name: "Agent", image: "https://agent.example/pic.png" }) }));
    expect(img).toBe("https://agent.example/pic.png");
  });

  it("a token URI read the RPC never answered is no reading: incomplete, with no URI cached", async () => {
    const busy = { readContract: async () => { throw new HttpRequestError({ url: "https://rpc.example", status: 429, details: "RPC request budget exhausted; serving stored data" }); } } as unknown as PublicClient;
    const rejected = await resolveCardDetails(busy, identity({}));
    expect(rejected.complete).toBe(false);
    expect(rejected.card).toBeNull();
    expect("tokenUri" in rejected.sources).toBe(false);
    // A revert is an answer: the URI is known to be none, and that is kept so it isn't asked again.
    const reverted = await resolveCardDetails(client({}), identity({}));
    expect(reverted.complete).toBe(true);
    expect(reverted.sources.tokenUri).toBeNull();
  });

  it("a registry URI read the RPC never answered leaves the card incomplete; an adapter with no registry is an answer", async () => {
    const registry = "0x8004a169fb4a3325136eb29fa0ceb6d2e539a432";
    const c = {
      readContract: async ({ address }: { address: string }) => {
        if (address === registry) throw new HttpRequestError({ url: "https://rpc.example", status: 429, details: "RPC request budget exhausted; serving stored data" });
        return json({ name: "Punk #7", image: "ipfs://bafy/7.png" });
      },
    } as unknown as PublicClient;
    const rejected = await resolveCardDetails(c, identity({ agentIds: [42n] }), registry);
    expect(rejected.complete).toBe(false);
    expect(rejected.sources).toEqual({ tokenUri: expect.any(String) }); // the token URI is kept for next time
    // the registry address itself couldn't be read: not an answer either
    expect((await resolveCardDetails(c, identity({ agentIds: [42n] }), undefined)).complete).toBe(false);
    // the adapter answered that it has no registry: complete, with no agent file to fetch
    const none = await resolveCardDetails(c, identity({ agentIds: [42n] }), null);
    expect(none.complete).toBe(true);
    expect(none.sources.agentUri).toBeNull();
  });

  it("is null when tokenURI reverts and there is no agent card", async () => {
    expect(await resolved(client({}), identity({}))).toBeNull();
  });

  it("never returns a scheme a browser can't load", async () => {
    const c = client({ tokenURI: () => json({ image: "ftp://nope/pic.png" }) });
    expect(await resolved(c, identity({}))).toBeNull();
  });

  it("does not look up token metadata for account standards", async () => {
    let reads = 0;
    const c = client({ tokenURI: () => (reads++, json({ image: "https://x/y.png" })) });
    expect(await resolved(c, identity({ standard: Standard.ACCOUNT }))).toBeNull();
    expect(reads).toBe(0);
  });

  it("keeps the token's name and description, and lets the agent card fill what the token left blank", async () => {
    const c = client({ tokenURI: () => json({ name: "Punk #7", image: "ipfs://bafy/7.png" }) });
    const id = identity({ agentURI: json({ name: "PunkBot", description: "Trades punks, politely." }) });
    expect(await resolveCard(c, id)).toEqual({
      image: "/ipfs/bafy/7.png",
      name: "Punk #7",
      description: "Trades punks, politely.",
      source: "token",
      agentName: "PunkBot",
    });
  });

  it("keeps the registration file's services and what it says about itself - the agent's file only, never the token's", async () => {
    const services = [{ name: "web", endpoint: "https://agent.example/info", version: "1" }, { name: "A2A", endpoint: "https://agent.example/card" }, { name: "", endpoint: "x" }, "junk"];
    const c = client({ tokenURI: () => json({ name: "Token", services: [{ name: "web", endpoint: "https://token.example" }], active: false }) });
    const card = await resolveCard(c, identity({ agentURI: json({ name: "Agent", services, active: true, x402Support: false }) }));
    expect(card).toMatchObject({
      services: [{ name: "web", endpoint: "https://agent.example/info", version: "1" }, { name: "A2A", endpoint: "https://agent.example/card" }],
      active: true,
      x402Support: false,
    });
    const plain = await resolveCard(c, identity({ agentURI: json({ name: "Agent" }) }));
    expect(plain).not.toHaveProperty("services");
    expect(plain).not.toHaveProperty("active");
  });

  it("reads a minted agent's registration file from the registry when the adapter never emitted its URI", async () => {
    const registry = "0x8004a169fb4a3325136eb29fa0ceb6d2e539a432";
    const asked: unknown[] = [];
    const c = {
      readContract: async ({ address, args }: { address: string; args: readonly unknown[] }) => {
        if (address !== registry) return json({ name: "Normie #93", image: "https://normies.example/93.png" });
        asked.push(args[0]);
        return json({ name: "Normie #93 - Mina", description: "Chain-native dreamer." });
      },
    } as unknown as PublicClient;
    const card = await resolveCard(c, identity({ tokenId: 93n, agentIds: [32340n] }), registry);
    expect(asked).toEqual([32340n]);
    expect(card).toMatchObject({ name: "Normie #93", agentName: "Normie #93 - Mina", image: "https://normies.example/93.png", description: "Chain-native dreamer." });
  });
});

describe("collection documents", () => {
  it("keeps an inline image whole, however long", () => {
    const svg = `data:image/svg+xml;base64,${Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg">${"<rect/>".repeat(1000)}</svg>`).toString("base64")}`;
    expect(svg.length).toBeGreaterThan(2000);
    expect(parseCollection({ name: "Delphi", image: svg })?.image).toBe(svg);
  });
});


describe("metadata cache identity", () => {
  it("invalidates a token-only card when an ERC-8004 registration is added", () => {
    const id = identity({});
    expect(cardKey(id)).not.toBe(cardKey({ ...id, agentIds: [42n] }));
  });
});
