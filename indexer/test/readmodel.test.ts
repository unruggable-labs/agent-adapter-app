import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import type { Address, Hex, PublicClient } from "viem";
import { ProjectionStore, type LogEvent } from "../src/projection.js";
import { addressView, collectionView, listAttestations, listCollections, listIdentities, search, type ChainScope } from "../src/queries.js";
import { followHolders, ReadModel } from "../src/readmodel.js";
import { SqlStore } from "../src/sqlstore.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openChain, reportStatus, Requests, requestsFile, takeRequests } from "../src/reader.js";
import { handleApi, type ApiChain } from "../src/service.js";
import { TokenInventory } from "../src/tokens.js";
import type { ChainStatus } from "../src/runtime.js";
import { setFreshnessInterval } from "../src/statements.js";
import { AttestationType, computeAttestationId, computeUbid, Standard } from "../src/ubid.js";
import { ViewCache, ViewReader } from "../src/views.js";
import { AdvisoryStore, SqlAdvisories } from "../src/advisories.js";

const ADAPTER = "0x9fe46736679d2d9a65f0992f2272de9f3c7fa6e0" as Address;
const ZERO32 = `0x${"00".repeat(32)}` as Hex;
const address = (n: number) => `0x${n.toString(16).padStart(40, "0")}` as Address;
const PUNKS = address(0xa1);
const KITTIES = address(0xa2);
const WHALE = address(0xb1);

/**
 * One chain with a table: a few dozen identities in two collections and some accounts, some
 * minted, some starred, some held by one address. `plain` is the same chain without the table,
 * which is how every list was answered before it.
 */
function chain(slug: string, chainId: bigint, seed: number, file = ":memory:") {
  const store = new ProjectionStore(chainId, ADAPTER);
  const db = new DatabaseSync(file);
  if (file !== ":memory:") db.exec("PRAGMA journal_mode = WAL");
  let block = 10;
  const stamp = { events: 0 };
  const apply = (eventName: string, args: Record<string, unknown>) => {
    store.apply({ blockNumber: BigInt(block), logIndex: 0, eventName, args, transactionHash: `0x${block.toString(16).padStart(64, "0")}` } as LogEvent);
    stamp.events++;
    block += 1 + ((block * seed) % 3);
  };
  const ubidOf = (standard: Standard, bound: Address, tokenId: bigint) => computeUbid(chainId, ADAPTER, standard, bound, tokenId);
  const register = (standard: Standard, bound: Address, tokenId: bigint) =>
    apply("CounterfactualAgentRegistered", { ubid: ubidOf(standard, bound, tokenId), boundAddress: bound, tokenId, standard, emitter: address(0xee), agentURI: null, metadata: [] });
  const point = (account: Address, bound: Address, tokenId: bigint) => apply("WalletUBIDSet", { account, standard: Standard.ERC721, boundAddress: bound, tokenId, ubid: ubidOf(Standard.ERC721, bound, tokenId), setBy: account });
  const mint = (bound: Address, tokenId: bigint, agentId: bigint) => apply("AgentBound", { agentId, standard: Standard.ERC721, boundAddress: bound, tokenId, registeredBy: address(0xee) });
  const star = (attester: Address, ubid: Hex, data: Hex = "0x01") =>
    apply("Attested", { attester, attestationType: AttestationType.STAR, ubid, attestationId: computeAttestationId(chainId, ADAPTER, attester, ubid, AttestationType.STAR, BigInt(block), ZERO32, data), variant: ZERO32, data });

  // The advisories in the same file as the tables, as a chain's are.
  const views = new ViewCache(store, {} as PublicClient, {}, new AdvisoryStore(db));
  // Block times that climb with the block, offset per chain so two chains interleave.
  const timeOf = (o: { blockNumber: bigint }) => 1_700_000_000 + Number(o.blockNumber) * 7 + seed;
  const model = new ReadModel(db, store, (id) => views.holder(id), timeOf, views, () => `${stamp.events}`);
  followHolders(views.advisories, model);

  for (let t = 0; t < 14; t++) register(Standard.ERC721, t % 3 ? PUNKS : KITTIES, BigInt(seed * 100 + 40 - t * 3));
  for (let a = 0; a < 4; a++) register(Standard.ACCOUNT, address(0xc0 + a + seed), 0n);
  mint(PUNKS, BigInt(seed * 100 + 40 - 3), 9001n);
  mint(KITTIES, BigInt(seed * 100 + 40 - 9), 9002n);
  const tokens = [...store.identities.values()].filter((i) => i.standard === Standard.ERC721);
  tokens.forEach((id, i) => { for (let s = 0; s < (i * seed) % 4; s++) star(address(0xd0 + s), id.ubid); });
  star(address(0xd0), tokens[1].ubid, "0x00"); // and one taken back
  // Ratings, some by the whale, and statements about UBIDs nobody has registered.
  const rate = (attester: Address, ubid: Hex, score: number) => {
    const data = `0x${score.toString(16).padStart(2, "0")}` as Hex;
    apply("Attested", { attester, attestationType: AttestationType.RATING, ubid, attestationId: computeAttestationId(chainId, ADAPTER, attester, ubid, AttestationType.RATING, BigInt(block), ZERO32, data), variant: ZERO32, data });
  };
  tokens.forEach((id, i) => { if (i % 3 === 0) rate(WHALE, id.ubid, 50 + i); });
  rate(address(0xd1), ubidOf(Standard.ERC721, PUNKS, 777_777n), 80);
  star(WHALE, ubidOf(Standard.ERC721, KITTIES, 888_888n));
  views.advisories.write({ holders: new Map(tokens.map((id, i) => [id.ubid, { holder: i % 2 ? WHALE : address(0xb2 + i), ownerless: false, at: 1 }])) });
  // Pictures for some tokens, a name for one collection, and a third collection under two standards.
  views.advisories.write({
    cards: new Map(tokens.filter((_, i) => i % 2 === 0).map((id, i) => [id.ubid, { key: "k", card: { image: `https://example.com/${seed}-${i % 5}.png`, name: null, description: null, source: "token" as const }, at: 1 }])),
    contracts: new Map([[PUNKS, { trustBase: null, name: "DemoPunks", collection: null, at: 1 }]]),
  });
  register(Standard.ERC1155, address(0xa3), 1n);
  register(Standard.ERC721, address(0xa3), 2n);
  model.ready();

  const scope: ChainScope = { slug, label: slug, store, views, timeOf, readModel: model };
  const plain: ChainScope = { slug, label: slug, store, views, timeOf };
  return { store, db, views, model, scope, plain, register, mint, star, point, ubidOf, tokens, stamp, chainId };
}

const QUERIES = [
  "", "limit=5", "limit=5&offset=5", "limit=7&offset=30", "limit=200",
  "sort=stars", "sort=stars&limit=6&offset=4", "sort=tokenId", "sort=tokenId&limit=4&offset=9",
  // A column's header, clicked: either way round, on any page, under any filter.
  "sort=stars&dir=asc", "sort=stars&dir=asc&limit=6&offset=4", "sort=rating", "sort=rating&dir=asc", "sort=rating&limit=5&offset=3", "sort=rating&dir=asc&standard=ERC721",
  "sort=created", "sort=created&dir=asc", "dir=asc&limit=7&offset=30", "sort=created&dir=asc&registration=registered", "sort=name", "sort=name&dir=desc", "sort=name&dir=desc&limit=4&offset=2", `bound=${PUNKS}&sort=rating`,
  "standard=ERC721", "standard=ACCOUNT", "standard=ERC721,ACCOUNT", "standard=NOPE",
  "registration=registered", "registration=counterfactual", "registration=unclaimed", "registration=claimed", "registration=registered,claimed",
  `bound=${PUNKS}`, `bound=${PUNKS}&sort=stars`, `bound=${PUNKS}&sort=tokenId&limit=3`, `bound=${KITTIES}&registration=registered`,
  `holder=${WHALE}`, `holder=${WHALE}&limit=3&offset=2`, `holder=${address(0xc1)}`, `wallet=${WHALE}`,
  "tokenId=140", "tokenId=notanumber", `bound=${PUNKS.toUpperCase().replace("0X", "0x")}`,
  // The search box: text in its names, a number, a 0x prefix.
  "q=demo", "q=DEMOPUNKS", "q=punks%20%23", "q=nothing-like-it", "q=%23", `bound=${PUNKS}&q=demo&sort=stars`,
  "q=137", "q=%23137", "q=9001", "q=%239002", "q=007", "q=0", "q=237",
  "q=0x", "q=0x0000000000000000000000000000000000000000", `q=${PUNKS}`, `q=${WHALE}`, `q=${WHALE.slice(0, 30)}`, "q=0xff", "q=0x00000000000000000000000000000000000000c",
  // Created in a window.
  "from=1700000100&to=1700000200", "from=1700000150", "to=1700000150", "from=1&to=2", "from=1700000100&to=1700000300&standard=ERC721&sort=stars", "from=abc",
  "registration=claimed&from=1700000100&to=1700000300", "registration=claimed&from=1700000200", "registration=registered,claimed&to=1700000250",
  // By name.
  "sort=name", "sort=name&limit=5&offset=3", `bound=${PUNKS}&sort=name`, "q=demo&sort=name&limit=4", "standard=ACCOUNT&sort=name",
];

function same(scopes: ChainScope[], plains: ChainScope[]) {
  for (const q of QUERIES) {
    const fromTable = listIdentities(scopes, new URLSearchParams(q));
    const fromStore = listIdentities(plains, new URLSearchParams(q));
    expect(fromTable.total, q).toBe(fromStore.total);
    expect(fromTable.items.map((i) => `${i.chain}:${i.ubid}`), q).toEqual(fromStore.items.map((i) => `${i.chain}:${i.ubid}`));
  }
}

const STATEMENT_QUERIES = [
  "", "limit=5", "limit=5&offset=5", "limit=9&offset=40", "limit=200",
  "dir=asc", "dir=asc&limit=5&offset=5", "dir=asc&type=RATING", `dir=asc&attester=${WHALE}`,
  "type=STAR", "type=RATING", "type=STAR,RATING", "type=NOPE", "standard=ERC721", "standard=ACCOUNT",
  `attester=${WHALE}`, `attester=${WHALE}&type=RATING&limit=3&offset=1`, `attester=${address(0xd0)}`, `attester=${address(0x99)}`,
  "resolution=resolved", "resolution=unresolved", "resolution=unresolved&type=STAR",
  "from=1700000200&to=1700000400", "from=1700000300", "to=1700000300&type=STAR", "resolution=resolved&from=1700000200&to=1700000500", "resolution=unresolved&from=1&to=9999999999", "from=abc",
  "resolution=unresolved&from=1700000300", "resolution=unresolved&to=1700000400", "resolution=unresolved&from=1700000250&to=1700000400&type=STAR",
];

function sameStatements(scopes: ChainScope[], plains: ChainScope[], extra: string[] = []) {
  for (const q of [...STATEMENT_QUERIES, ...extra]) {
    const fromTable = listAttestations(scopes, new URLSearchParams(q));
    const fromStore = listAttestations(plains, new URLSearchParams(q));
    expect(fromTable.total, q).toBe(fromStore.total);
    expect(fromTable.items.map((a) => `${a.chain}:${a.attestationId}`), q).toEqual(fromStore.items.map((a) => `${a.chain}:${a.attestationId}`));
  }
}

describe("the statements table", () => {
  it("answers every list of statements the store answers, the same rows in the same order, on one chain and across two", () => {
    const a = chain("alpha", 1n, 1);
    const b = chain("beta", 2n, 2);
    const about = [`ubid=${a.tokens[3].ubid}`, `ubid=${a.tokens[3].ubid}&type=STAR`];
    sameStatements([a.scope], [a.plain], about);
    sameStatements([b.scope], [b.plain]);
    sameStatements([a.scope, b.scope], [a.plain, b.plain], about);
    sameStatements([b.scope, a.scope], [b.plain, a.plain]);
    // A date range is still the store's to answer.
    expect(listAttestations([a.scope], new URLSearchParams("from=1&to=9999999999")).total).toBe(listAttestations([a.plain], new URLSearchParams("from=1&to=9999999999")).total);
  });

  it("follows the store: a new statement is in the next list, and one about a UBID becomes resolved when that UBID is registered", () => {
    const a = chain("alpha", 1n, 1);
    const orphan = a.ubidOf(Standard.ERC721, PUNKS, 777_777n);
    expect(listAttestations([a.scope], new URLSearchParams("resolution=unresolved")).items.map((s) => s.ubid)).toContain(orphan);
    a.register(Standard.ERC721, PUNKS, 777_777n);
    expect(listAttestations([a.scope], new URLSearchParams("resolution=unresolved")).items.map((s) => s.ubid)).not.toContain(orphan);
    expect(listAttestations([a.scope], new URLSearchParams(`ubid=${orphan}&standard=ERC721`)).total).toBe(1);
    a.star(address(0xf7), orphan);
    expect(listAttestations([a.scope], new URLSearchParams("limit=1")).items[0].ubid).toBe(orphan);
    sameStatements([a.scope], [a.plain]);
    expect(a.model.reconcileStatements(1000)).toBe(0);
    // And a row that differs is found and rewritten.
    a.db.prepare("UPDATE rm_attestations SET attester = 'nobody' WHERE ubid = ?").run(orphan);
    expect(a.model.reconcileStatements(1000)).toBe(2);
    sameStatements([a.scope], [a.plain]);
  });

  it("an address's answer is the same from the tables as from the store", () => {
    const a = chain("alpha", 1n, 1);
    const b = chain("beta", 2n, 2);
    for (const who of [WHALE, address(0xd0), address(0xc1), PUNKS, address(0x99)]) {
      for (const [scopes, plains] of [[[a.scope], [a.plain]], [[a.scope, b.scope], [a.plain, b.plain]]] as const) {
        const t = addressView([...scopes], who);
        const s = addressView([...plains], who);
        const shape = (v: typeof t) => ({
          chains: v.chains, holdsTotal: v.holdsTotal, namedByTotal: v.namedByTotal, boundHereTotal: v.boundHereTotal, statementsTotal: v.statementsTotal,
          holds: v.holds.map((i) => i.ubid), statements: v.statements.map((x) => x.attestationId), self: v.self?.ubid ?? null,
        });
        expect(shape(t), who).toEqual(shape(s));
      }
    }
  });
});

describe("the registry read from its rows", () => {
  it("is the registry the fold holds: every identity, statement, trail, agent and reputation, and who operates an address", () => {
    const a = chain("alpha", 1n, 1);
    // An account record that points at a token's identity, so there is a wallet to resolve.
    a.point(address(0xc1), a.tokens[2].boundAddress, a.tokens[2].tokenId);
    a.register(Standard.ERC721, PUNKS, 555n); // and something after the table was first built
    a.star(address(0xf1), a.ubidOf(Standard.ERC721, PUNKS, 555n));
    a.model.flush();
    const sql = new SqlStore(a.db, a.chainId, ADAPTER);

    expect(a.store.identities.size).toBeGreaterThan(20);
    for (const [ubid, id] of a.store.identities) {
      expect(sql.identity(ubid), ubid).toEqual(id);
      expect(sql.reputation(ubid), ubid).toEqual(a.store.reputation(ubid));
      expect(sql.attestationsAbout(ubid), ubid).toEqual(a.store.attestationsAbout(ubid));
    }
    for (const [id, statement] of a.store.attestations) expect(sql.attestation(id), id).toEqual(statement);
    for (const [ubid, trail] of a.store.history) expect(sql.historyOf(ubid), ubid).toEqual(trail);
    for (const [id, agent] of a.store.agents) expect(sql.agent(id)).toEqual(agent);
    expect(a.store.agents.size).toBe(2);
    // What the stats' table of projects adds up - identities, standards, stars, ratings - a project at a time.
    const rollup = sql.projectRollup();
    expect(rollup).toEqual(a.store.projectRollup());
    expect([...rollup.values()].some((p) => p.ratings > 0 && p.stars > 0 && p.ubids.length > 3)).toBe(true);
    for (const who of [address(0xc1), address(0xc2), WHALE, PUNKS, address(0x99)]) expect(sql.resolveWallet(who), who).toEqual(a.store.resolveWallet(who));
    expect(sql.resolveWallet(address(0xc1))?.designation?.ubid).toBe(a.tokens[2].ubid);
    expect(sql.identity(a.ubidOf(Standard.ERC721, PUNKS, 123_456n))).toBeUndefined();
    expect(sql.historyOf(a.ubidOf(Standard.ERC721, PUNKS, 123_456n))).toEqual([]);
    expect(sql.counts()).toEqual({ identities: a.store.identities.size, attestations: a.store.attestations.size, agents: 2, dropped: a.store.dropped.length, inertRevocations: 0 });
    expect(sql.isLegacy({ blockNumber: 5n, logIndex: 0 })).toBe(false);
  });
});

describe("the API, from the file alone", () => {
  /** A chain with a file, the indexing process's view of it, and a second connection that only reads. */
  function served(slug: string, chainId: bigint, seed: number, dir: string) {
    const a = chain(slug, chainId, seed, join(dir, `${slug}.sqlite`));
    a.point(address(0xc1), a.tokens[2].boundAddress, a.tokens[2].tokenId);
    a.views.advisories.write({ txRefs: new Map([[`0x${"ab".repeat(32)}` as Hex, { found: true, at: 5 }]]) });
    // PUNKS has a token list: its bound tokens and a few nobody has bound.
    new TokenInventory(a.store, {} as PublicClient, a.db);
    a.db.prepare("INSERT INTO token_listings (address, state, method, supply, listed_at, checked_at) VALUES (?, 'listed', 'sequential', NULL, 1, 1)").run(PUNKS);
    const put = a.db.prepare("INSERT INTO collection_tokens (address, token_id, holder, name, image, meta_at) VALUES (?, ?, ?, ?, ?, ?)");
    a.tokens.filter((t) => t.boundAddress === PUNKS).forEach((t, i) => put.run(PUNKS, t.tokenId.toString(), i % 2 ? WHALE : address(0xb7), i % 3 ? `Punk ${t.tokenId}` : null, null, 1));
    for (const free of [3n, 2n, 900_000n]) put.run(PUNKS, free.toString(), WHALE, free === 2n ? "Loose Punk" : null, null, null);
    const tokens = new TokenInventory(a.store, {} as PublicClient, a.db);
    a.model.flush();
    const status: ChainStatus = { state: "live", syncedTo: "99", head: "99", lastSyncAt: 5, error: null };
    reportStatus(join(dir, `${slug}.sqlite`), status, []);
    const memory: ApiChain = { ...a.scope, tokens, chainId, adapter: ADAPTER, status: () => status };
    const file = openChain({ slug, label: slug, chainId, adapter: ADAPTER }, join(dir, `${slug}.sqlite`), { timeOf: a.scope.timeOf });
    return { ...a, memory, file };
  }

  it("answers every request the indexing process answers, with the same body", async () => {
    const dir = mkdtempSync(join(tmpdir(), "adapter-reader-"));
    try {
      const a = served("alpha", 1n, 1, dir);
      const b = served("beta", 2n, 2, dir);
      const ubid = a.tokens[3].ubid;
      const statement = [...a.store.attestations.keys()][4];
      const paths = [
        "overview",
        ...QUERIES.map((q) => `identities?${q}`),
        ...STATEMENT_QUERIES.map((q) => `attestations?${q}`),
        `attestations?ubid=${ubid}`,
        ...a.tokens.slice(0, 6).flatMap((t) => [`identity/${t.ubid}`, `identity/${t.ubid}?viewer=${WHALE}`, `identity/${t.ubid}?viewer=${address(0xd0)}`, `history/${t.ubid}`, `history/${t.ubid}?limit=1`]),
        `identity/${a.ubidOf(Standard.ERC721, PUNKS, 123_456n)}`, `history/${a.ubidOf(Standard.ERC721, PUNKS, 123_456n)}`, "identity/nope",
        ...["demo", "9001", "0x0000", PUNKS, WHALE, address(0xc1), ubid.slice(0, 12), "zzz", ""].map((q) => `search?q=${encodeURIComponent(q)}`),
        ...[WHALE, PUNKS, KITTIES, address(0xc1), address(0xc2), address(0xd0), address(0x99)].flatMap((x) => [`address/${x}`, `wallet/${x}`]),
        `txref/0x${"ab".repeat(32)}`, `txref/0x${"cd".repeat(32)}`,
        `attestation/${statement}`, `attestation/0x${"00".repeat(32)}`,
        "collections", "collections?sort=newest&limit=2", "collections?q=demo", `collection/${PUNKS}`, `collection/${address(0x99)}`,
        ...["", "limit=3&offset=2", "bound=yes", "bound=no", `holder=${WHALE}`, "q=punk", "q=loose", "q=2", "q=9001", "sort=stars", "sort=name", "sort=name&bound=no"].map((q) => `collection/${PUNKS}/tokens?${q}`),
        `collection/${KITTIES}/tokens`,
        "nothing/here",
      ];
      for (const [memory, file] of [[[a.memory], [a.file]], [[b.memory], [b.file]], [[a.memory, b.memory], [a.file, b.file]]] as const) {
        for (const path of paths) {
          const fromFile = await handleApi([...file], path);
          const fromMemory = await handleApi([...memory], path);
          expect(fromFile.status, path).toBe(fromMemory.status);
          expect(JSON.parse(fromFile.body), path).toEqual(JSON.parse(fromMemory.body));
        }
      }
      // The answers are not all "nothing": a profile, a page of tokens, a wallet.
      const tokens = JSON.parse((await handleApi([a.file], `collection/${PUNKS}/tokens`)).body);
      expect(tokens.total).toBeGreaterThan(5);
      expect(tokens.items.some((t: { identity: unknown }) => t.identity)).toBe(true);
      expect(JSON.parse((await handleApi([a.file], `wallet/${address(0xc1)}`)).body)).not.toBeNull();
      expect(JSON.parse((await handleApi([a.file], "overview")).body).identities).toBe(a.store.identities.size);

      // What the reader would like read reaches the worker as rows: an out-of-date card, the names of unbound tokens.
      const asked = { cards: [] as Hex[], tokens: [] as string[] };
      takeRequests(new Requests(new DatabaseSync(requestsFile(join(dir, "alpha.sqlite")))), { card: (u) => asked.cards.push(u), tokens: (address, ids) => asked.tokens.push(...ids.map((i) => `${address}:${i}`)) });
      expect(asked.cards.length).toBeGreaterThan(0);
      expect(asked.tokens).toContain(`${PUNKS}:900000`);
      takeRequests(new Requests(new DatabaseSync(requestsFile(join(dir, "alpha.sqlite")))), { card: (u) => asked.cards.push(`again:${u}` as Hex), tokens: () => {} });
      expect(asked.cards.some((c) => c.startsWith("again"))).toBe(false); // taken once
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps what it read until the file changes, and answers with the change as soon as it has", async () => {
    const dir = mkdtempSync(join(tmpdir(), "adapter-reader-"));
    try {
      const a = served("alpha", 1n, 1, dir);
      const ubid = a.tokens[4].ubid;
      const stars = async () => JSON.parse((await handleApi([a.file], `identity/${ubid}`)).body).reputation.stars as number;
      const first = await stars();
      // The file changes: the next answer has it.
      a.star(address(0xe1), ubid);
      a.model.flush();
      expect(await stars()).toBe(first + 1);
      // Between two looks at whether the file changed, what was read is what is answered...
      setFreshnessInterval(60_000);
      expect(await stars()).toBe(first + 1);
      a.star(address(0xe2), ubid);
      a.model.flush();
      expect(await stars()).toBe(first + 1);
      // ...and at the next look, the change.
      setFreshnessInterval(0);
      expect(await stars()).toBe(first + 2);
      // A collection's bound tokens are kept the same way: the same lookup until a row changes, then a new one,
      // from the file and in the process that writes it.
      const punk = a.tokens.find((t) => t.boundAddress === PUNKS)!;
      for (const tables of [a.file.readModel!, a.model]) {
        const before = tables.boundTokens(PUNKS, Standard.ERC721);
        expect(tables.boundTokens(PUNKS, Standard.ERC721)).toBe(before);
        a.star(address(tables === a.model ? 0xe4 : 0xe3), punk.ubid);
        a.model.flush();
        const after = tables.boundTokens(PUNKS, Standard.ERC721);
        expect(after).not.toBe(before);
        expect(after.get(punk.tokenId)!.stars).toBe(before.get(punk.tokenId)!.stars + 1);
      }
      for (const chains of [[a.file], [a.memory]]) {
        const top = JSON.parse((await handleApi(chains, `collection/${PUNKS}/tokens?sort=stars&limit=50`)).body).items.find((t: { tokenId: string }) => t.tokenId === punk.tokenId.toString());
        expect(top.identity.reputation.stars).toBe(a.file.readModel!.boundTokens(PUNKS, Standard.ERC721).get(punk.tokenId)!.stars);
      }
      // The status and the requests are not in the chain's file, so neither is a change to it.
      setFreshnessInterval(0);
      const kept = a.file.store.identity(ubid);
      reportStatus(join(dir, "alpha.sqlite"), { state: "live", syncedTo: "100", head: "100", lastSyncAt: 6, error: null }, []);
      a.file.views.requestCardRefresh(a.tokens[1]);
      expect(a.file.store.identity(ubid)).toBe(kept); // the very same object: nothing was read again
      expect(a.file.status().syncedTo).toBe("100");
    } finally {
      setFreshnessInterval(0);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("says so when the indexing process has stopped reporting", () => {
    const dir = mkdtempSync(join(tmpdir(), "adapter-reader-"));
    try {
      const a = served("alpha", 1n, 1, dir);
      const later = openChain({ slug: "alpha", label: "alpha", chainId: 1n, adapter: ADAPTER }, join(dir, "alpha.sqlite"), { now: () => Date.now() + 10 * 60_000 });
      expect(a.file.problems()).toEqual([]);
      expect(later.status().state).toBe("stalled");
      expect(later.problems()[0]).toContain("hasn't reported for 600 seconds");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("the search box, from the tables", () => {
  it("finds the same hits with the same notes in the same order", () => {
    const a = chain("alpha", 1n, 1);
    const b = chain("beta", 2n, 2);
    a.point(address(0xc1), a.tokens[2].boundAddress, a.tokens[2].tokenId);
    const someUbid = a.tokens[5].ubid;
    const asked = [
      "demo", "DEMO", "punks #1", "nothing-like-it", "", "  ",
      "9001", "#9002", "9", "#90", "137", "1", "007",
      "0x", "0x0", "0x0000", "0x00000000000000000000000000000000000000", PUNKS, KITTIES, WHALE, address(0xc1), address(0xc2), address(0x99),
      someUbid, someUbid.slice(0, 10), someUbid.slice(0, 5), "0xzz",
    ];
    for (const [scopes, plains] of [[[a.scope], [a.plain]], [[b.scope], [b.plain]], [[a.scope, b.scope], [a.plain, b.plain]], [[b.scope, a.scope], [b.plain, a.plain]]] as const) {
      for (const q of asked) {
        const shape = (hits: ReturnType<typeof search>) => hits.map((h) => (h.kind === "address" ? `@${h.address}` : `${h.identity.chain}:${h.identity.ubid}:${h.note ?? ""}:${h.tone ?? ""}`));
        expect(shape(search([...scopes], q)), q).toEqual(shape(search([...plains], q)));
      }
    }
    // And there is something found to compare.
    expect(search([a.scope], "demo").length).toBe(8);
    expect(search([a.scope], WHALE)[0]).toEqual({ kind: "address", address: WHALE });
    expect(search([a.scope], address(0xc2)).some((h) => h.kind === "identity" && h.note === "this address is the agent")).toBe(true);
  });
});

describe("a view built from the rows", () => {
  it("is the view the indexing process builds, for every identity: names, holder, card, reputation, flags", () => {
    const a = chain("alpha", 1n, 1);
    a.point(address(0xc1), a.tokens[2].boundAddress, a.tokens[2].tokenId);
    a.views.advisories.write({ txRefs: new Map([[`0x${"ab".repeat(32)}` as Hex, { found: true, at: 5 }]]) });
    a.model.flush();
    const reader = new ViewReader(new SqlStore(a.db, a.chainId, ADAPTER), new SqlAdvisories(a.db));
    let withCards = 0, withHolders = 0;
    for (const id of a.store.identities.values()) {
      const mine = a.views.view(id);
      expect(reader.view(id), id.ubid).toEqual(mine);
      expect(reader.summary(id), id.ubid).toEqual(a.views.summary(id));
      expect(reader.searchText(id)).toBe(a.views.searchText(id));
      expect(reader.advisoryOf(id.ubid)).toEqual(a.views.advisoryOf(id.ubid));
      if (mine.card) withCards++;
      if (mine.currentControllerHolder) withHolders++;
    }
    // The views carry something to compare.
    expect(withCards).toBeGreaterThan(3);
    expect(withHolders).toBeGreaterThan(10);
    expect(reader.txRef(`0x${"ab".repeat(32)}` as Hex)).toBe("found");
    expect(reader.txRef(`0x${"cd".repeat(32)}` as Hex)).toBeNull();
    expect(reader.advisories.contract(PUNKS)).toEqual(a.views.advisories.contract(PUNKS));
  });
});

describe("collections, from the table", () => {
  it("lists the same collections with the same rows in the same order, and answers for one the same", () => {
    const a = chain("alpha", 1n, 1);
    const b = chain("beta", 2n, 2);
    for (const [scopes, plains] of [[[a.scope], [a.plain]], [[b.scope], [b.plain]], [[a.scope, b.scope], [a.plain, b.plain]]] as const) {
      for (const q of ["", "sort=newest", "limit=1", "limit=1&offset=1", "limit=2&offset=1&sort=newest", "q=demo", "q=0x0000", "q=nothing"]) {
        expect(listCollections([...scopes], new URLSearchParams(q)), q).toEqual(listCollections([...plains], new URLSearchParams(q)));
      }
      for (const contract of [PUNKS, KITTIES, address(0xa3), address(0x99), WHALE]) {
        expect(collectionView([...scopes], contract), contract).toEqual(collectionView([...plains], contract));
      }
    }
    // The rows carry something to compare: pictures, a name, counts.
    const punks = collectionView([a.scope], PUNKS)[0];
    expect(punks.name).toBe("DemoPunks");
    expect(punks.previews.length).toBeGreaterThan(0);
    // Its pictures come from the newest few cards that have been read, asked for in one query: an
    // identity with no card yet isn't looked up, however many of them are newest.
    const looked = a.scope.readModel!.newestWithCard(PUNKS, [5, 6, 7], 12);
    expect(looked.length).toBeGreaterThan(0);
    expect(looked.length).toBeLessThanOrEqual(12);
    expect(looked.every((u) => a.views.advisories.card(u)?.card)).toBe(true);
    expect([...a.store.identities.values()].some((i) => i.boundAddress === PUNKS && !a.views.advisories.card(i.ubid))).toBe(true); // and some have none
    expect(punks.registered).toBe(1);
    // Its agents' stars, added up: the same from the table as from walking the statements.
    expect(punks.stars).toBeGreaterThan(3);
    expect(punks.stars).toBe([...a.store.identities.values()].filter((i) => i.boundAddress === PUNKS).reduce((n, i) => n + a.store.reputation(i.ubid).stars, 0));
  });
});

describe("the identities table", () => {
  it("answers every list the store answers, with the same rows in the same order, on one chain and across two", () => {
    const a = chain("alpha", 1n, 1);
    const b = chain("beta", 2n, 2);
    same([a.scope], [a.plain]);
    same([b.scope], [b.plain]);
    same([a.scope, b.scope], [a.plain, b.plain]);
    same([b.scope, a.scope], [b.plain, a.plain]);
    // And the lists it has no columns for still come from the store.
    expect(listIdentities([a.scope], new URLSearchParams("sort=name")).total).toBe(20);
    expect(listIdentities([a.scope], new URLSearchParams(`q=${PUNKS.slice(0, 12)}`)).total).toBeGreaterThan(0);
  });

  it("follows the store: a new identity, a mint, a star and a holder read are in the next list", () => {
    const a = chain("alpha", 1n, 1);
    a.register(Standard.ERC721, PUNKS, 999n);
    const fresh = a.ubidOf(Standard.ERC721, PUNKS, 999n);
    expect(listIdentities([a.scope], new URLSearchParams("limit=1")).items[0].ubid).toBe(fresh);
    a.mint(PUNKS, 999n, 9100n);
    for (let s = 0; s < 9; s++) a.star(address(0xf0 + s), fresh);
    expect(listIdentities([a.scope], new URLSearchParams("sort=stars&limit=1")).items[0].ubid).toBe(fresh);
    expect(listIdentities([a.scope], new URLSearchParams("registration=registered")).items.map((i) => i.ubid)).toContain(fresh);
    a.views.advisories.write({ holders: new Map([[fresh, { holder: address(0xb9), ownerless: false, at: 2 }]]) });
    expect(listIdentities([a.scope], new URLSearchParams(`holder=${address(0xb9)}`)).items.map((i) => i.ubid)).toEqual([fresh]);
    same([a.scope], [a.plain]);
    expect(a.model.reconcile(1000)).toBe(0); // nothing went unreported
  });

  it("finds an identity by a name it is given later: a card read, a contract that says what it is called", () => {
    const a = chain("alpha", 1n, 1);
    const kitty = a.tokens.find((t) => t.boundAddress === KITTIES)!;
    expect(listIdentities([a.scope], new URLSearchParams("q=tabby")).total).toBe(0);
    a.views.advisories.write({ cards: new Map([[kitty.ubid, { key: "k", card: { image: null, name: "Tabby the Third", description: null, source: "token" as const }, at: 2 }]]) });
    expect(listIdentities([a.scope], new URLSearchParams("q=tabby")).items.map((i) => i.ubid)).toEqual([kitty.ubid]);
    expect(listIdentities([a.scope], new URLSearchParams("q=crypto")).total).toBe(0);
    a.views.advisories.write({ contracts: new Map([[KITTIES, { trustBase: null, name: "CryptoKitties", collection: null, at: 2 }]]) });
    expect(listIdentities([a.scope], new URLSearchParams("q=crypto")).total).toBe(listIdentities([a.plain], new URLSearchParams("q=crypto")).total);
    expect(listIdentities([a.scope], new URLSearchParams("q=crypto")).total).toBeGreaterThan(1);
    same([a.scope], [a.plain]);
    expect(a.model.reconcile(1000)).toBe(0);
  });

  it("is trusted after a restart when it was built from this log, built again when it wasn't, and after the store is emptied", () => {
    const a = chain("alpha", 1n, 1);
    const rows = () => (a.db.prepare("SELECT COUNT(*) AS n FROM rm_identities").get() as { n: number }).n;
    expect(rows()).toBe(20);
    const lines: string[] = [];
    const again = () => new ReadModel(a.db, a.store, (id) => a.views.holder(id), a.scope.timeOf, a.views, () => `${a.stamp.events}`, (l) => lines.push(l));
    // The same log: the table stands as it is.
    again().ready();
    expect(lines).toEqual([]);
    // Events the table never saw (the process stopped between an event and its row): built again.
    a.stamp.events++;
    again().ready();
    expect(lines.join()).toContain("20 identities and");
    // A reorg empties the store and folds a shorter log: the next list is the new store's.
    const kept = [...a.store.identities.values()].slice(0, 3);
    a.store.reset();
    kept.forEach((id, i) => a.store.apply({ blockNumber: BigInt(10 + i), logIndex: 0, eventName: "CounterfactualAgentRegistered", args: { ubid: id.ubid, boundAddress: id.boundAddress, tokenId: id.tokenId, standard: id.standard, emitter: address(0xee), agentURI: null, metadata: [] } } as LogEvent));
    expect(listIdentities([a.scope], new URLSearchParams("")).total).toBe(3);
    expect(rows()).toBe(3);
  });

  it("orders by rating either way round with the unrated last, and gains the rating columns where a table had none", () => {
    const a = chain("alpha", 1n, 1);
    const ratings = (q: string, scope = a.scope) => listIdentities([scope], new URLSearchParams(`${q}&limit=200`)).items.map((i) => i.reputation.ratingAverage);
    for (const scope of [a.scope, a.plain]) {
      const best = ratings("sort=rating", scope), worst = ratings("sort=rating&dir=asc", scope);
      const rated = best.filter((r) => r !== null) as number[];
      expect(rated.length).toBeGreaterThan(3);
      expect(rated).toEqual([...rated].sort((x, y) => y - x));
      expect(best.slice(rated.length).every((r) => r === null)).toBe(true);
      expect(worst.slice(0, rated.length)).toEqual([...rated].sort((x, y) => x - y));
      expect(worst.slice(rated.length).every((r) => r === null)).toBe(true);
    }
    // A table from before the columns: they are added where it stands and filled, and nothing is built again.
    const before = a.db.prepare("SELECT ubid, rating, raters FROM rm_identities ORDER BY ubid").all();
    a.db.exec("DROP INDEX IF EXISTS rm_identities_rating; ALTER TABLE rm_identities DROP COLUMN rating; ALTER TABLE rm_identities DROP COLUMN raters;");
    const lines: string[] = [];
    new ReadModel(a.db, a.store, (id) => a.views.holder(id), a.scope.timeOf, a.views, () => `${a.stamp.events}`, (l) => lines.push(l)).ready();
    expect(lines).toEqual([]);
    expect(a.db.prepare("SELECT ubid, rating, raters FROM rm_identities ORDER BY ubid").all()).toEqual(before);
    expect(before.filter((r) => (r as { rating: number | null }).rating !== null).length).toBeGreaterThan(3);
  });

  it("finds and rewrites a row that differs from the store, and says so", () => {
    const a = chain("alpha", 1n, 1);
    const lines: string[] = [];
    const model = new ReadModel(a.db, a.store, (id) => a.views.holder(id), a.scope.timeOf, a.views, () => `${a.stamp.events}`, (l) => lines.push(l));
    model.ready();
    a.db.prepare("UPDATE rm_identities SET stars = 99 WHERE ubid = ?").run(a.tokens[0].ubid);
    a.db.prepare("DELETE FROM rm_identities WHERE ubid = ?").run(a.tokens[1].ubid);
    expect(model.reconcile(1000)).toBe(2);
    expect(lines[0]).toContain("2 identity rows differed");
    expect(model.reconcile(1000)).toBe(0);
    same([{ ...a.scope, readModel: model }], [a.plain]);
  });

  it("leaves a list to the store while a row has no block time, rather than order it wrongly", () => {
    const a = chain("alpha", 1n, 1);
    const undated: ChainScope = { ...a.scope, timeOf: () => null };
    const model = new ReadModel(new DatabaseSync(":memory:"), a.store, (id) => a.views.holder(id), () => null, a.views, () => "x");
    model.ready();
    expect(model.usable).toBe(false);
    same([{ ...undated, readModel: model }], [{ ...a.plain, timeOf: () => null }]);
  });
});
