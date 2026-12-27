import { describe, expect, it } from "vitest";
import { OwnedNamesLookup } from "../src/ens-names.js";

const OWNER = "0xAbC0000000000000000000000000000000000001";

/** enswhois, answering from pages of rows; counts what it was asked and can be told to fail. */
function enswhois(pages: object[][], pageSize = 100) {
  const state = { asked: [] as { url: string; key: string | undefined }[], status: 200 };
  const total = pages.reduce((n, p) => n + p.length, 0);
  const ask = (async (url: string, init?: { headers?: Record<string, string> }) => {
    state.asked.push({ url, key: init?.headers?.["x-api-key"] });
    const page = Number(new URL(url).searchParams.get("page"));
    return new Response(JSON.stringify({ results: pages[page - 1] ?? [], total, page, page_size: pageSize }), { status: state.status });
  }) as typeof fetch;
  return { state, ask };
}

describe("a wallet's ENS names", () => {
  it("says where each name lives, keeps .eth names only, and puts the ones with a token first", async () => {
    const w = enswhois([[
      { name: "sub.old.eth", registry: "ensv1", ownership: { is_wrapped: false } },
      { name: "Zed.eth", registry: "ensv2", ownership: { is_wrapped: false } },
      { name: "wrapped.sub.eth", registry: "ensv1", ownership: { is_wrapped: true } },
      { name: "alpha.eth", registry: "ensv1", ownership: { is_wrapped: false } },
      { name: "ens.domains", registry: "ensv1", ownership: { is_wrapped: false } },
      { name: null },
      { name: "alpha.eth", registry: "ensv1", ownership: { is_wrapped: false } },
    ]]);
    const got = await new OwnedNamesLookup({ apiKey: "k", fetch: w.ask }).of(OWNER);
    expect(got).toEqual({
      names: [
        { name: "alpha.eth", where: "ENSv1" },
        { name: "wrapped.sub.eth", where: "ENSv1, wrapped" },
        { name: "zed.eth", where: "ENSv2" },
        { name: "sub.old.eth", where: null },
      ],
      more: false,
    });
    // Asked with the key, for the address in lower case.
    expect(w.state.asked).toHaveLength(1);
    expect(w.state.asked[0].key).toBe("k");
    expect(w.state.asked[0].url).toContain(`/address/${OWNER.toLowerCase()}/domains`);
  });

  it("reads on through the pages, by the page size enswhois says it gave, and says when there are more", async () => {
    const row = (i: number) => ({ name: `n${i}.eth`, registry: "ensv2" });
    const pages = Array.from({ length: 7 }, (_, p) => Array.from({ length: 25 }, (_, i) => row(p * 25 + i)));
    const w = enswhois(pages, 25);
    const got = await new OwnedNamesLookup({ apiKey: "k", fetch: w.ask }).of(OWNER);
    expect(w.state.asked).toHaveLength(5);
    expect(got.names).toHaveLength(125);
    expect(got.more).toBe(true);
    // Without a key it asks once: the box shares five requests a minute.
    const bare = enswhois(pages, 25);
    const one = await new OwnedNamesLookup({ fetch: bare.ask }).of(OWNER);
    expect(bare.state.asked).toHaveLength(1);
    expect(bare.state.asked[0].key).toBeUndefined();
    expect(one).toMatchObject({ more: true });
  });

  it("asks without the key when enswhois says the key is wrong, and says so", async () => {
    const asked: (string | undefined)[] = [];
    const ask = (async (_url: string, init?: { headers?: Record<string, string> }) => {
      const key = init?.headers?.["x-api-key"];
      asked.push(key);
      return key ? new Response("{}", { status: 401 }) : new Response(JSON.stringify({ results: [{ name: "alpha.eth", registry: "ensv2" }], total: 60, page: 1, page_size: 25 }), { status: 200 });
    }) as typeof fetch;
    let now = 1_000_000;
    const names = new OwnedNamesLookup({ apiKey: "wrong", fetch: ask, now: () => now });
    // The answer is had all the same, one page of it, as for anyone without a key.
    expect(await names.of(OWNER)).toEqual({ names: [{ name: "alpha.eth", where: "ENSv2" }], more: true });
    expect(asked).toEqual(["wrong", undefined]);
    expect(names.health).toMatchObject({ failures: 0, keyRejected: true });
    // The key isn't tried on every question, only again after a while.
    now += 61_000;
    await names.of(OWNER);
    expect(asked).toEqual(["wrong", undefined, undefined]);
    now += 10 * 60_000;
    await names.of(OWNER);
    expect(asked.slice(3)).toEqual(["wrong", undefined]);
  });

  it("keeps an answer for a minute, and neither keeps nor hides a failure", async () => {
    let now = 1_000_000;
    const w = enswhois([[{ name: "alpha.eth", registry: "ensv2" }]]);
    const names = new OwnedNamesLookup({ apiKey: "k", fetch: w.ask, now: () => now });
    await names.of(OWNER);
    await names.of(OWNER.toLowerCase());
    expect(w.state.asked).toHaveLength(1);
    expect(names.health).toMatchObject({ failures: 0, lastOkAt: now });
    now += 61_000;
    w.state.status = 429;
    await expect(names.of(OWNER)).rejects.toThrow("enswhois answered 429");
    await expect(names.of(OWNER)).rejects.toThrow();
    expect(w.state.asked).toHaveLength(3);
    expect(names.health).toMatchObject({ failures: 2, error: "enswhois answered 429" });
    w.state.status = 200;
    expect((await names.of(OWNER)).names).toHaveLength(1);
    expect(names.health.failures).toBe(0);
  });
});
