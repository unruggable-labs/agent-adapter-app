/**
 * How the indexer holds up at a size: a made-up chain of N identities, and what starting on it
 * and answering from it costs. Run by hand, before and after a change to how state is kept or
 * read, to see the change in numbers:
 *
 *   npm run bench              today's size, about one chain (30,000 identities)
 *   npm run bench -- 300000    ten times that
 *
 * No chain is read and nothing outside a temp folder is written. The numbers are this machine's:
 * compare runs with each other, not with production, where the CPU is slower.
 *
 * The shape is the awkward parts of the real one: most collections small and a few huge, one
 * address holding a few hundred bound tokens, one that has made thousands of statements, a card
 * for every identity.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Address, Hex, PublicClient } from "viem";
import { AdvisoryStore, type CardFact, type HolderFact } from "../src/advisories.js";
import { EventLog, type StoredEvent } from "../src/eventlog.js";
import { Ingester } from "../src/ingest.js";
import { ProjectionStore } from "../src/projection.js";
import { followHolders, ReadModel } from "../src/readmodel.js";
import { handleApi, type ApiChain } from "../src/service.js";
import { AttestationType, computeAttestationId, computeUbid, Standard } from "../src/ubid.js";
import { ViewCache } from "../src/views.js";

const CHAIN = 8453n;
const ADAPTER = "0x270d25d2c59a8bca1b0f40ad95ff7806c0025c27" as Address;
const hex = (n: number, length: number) => `0x${n.toString(16).padStart(length, "0")}` as Hex;
const address = (n: number) => hex(n, 40) as Address;
/** Holds a few hundred bound tokens; has made thousands of statements. */
const WHALE = address(5);
const BUSY = address(6);

const [mode, arg, file] = process.argv[2] === "measure" ? ["measure", process.argv[3], process.argv[4]] : ["generate", process.argv[2] ?? "30000", ""];
const N = Number(arg);
if (!Number.isInteger(N) || N < 100) throw new Error(`the size is a number of identities, 100 or more (got "${arg}")`);

if (mode === "generate") {
  const dir = mkdtempSync(join(tmpdir(), "adapter-bench-"));
  const path = join(dir, "bench.sqlite");
  try {
    const started = performance.now();
    generate(path);
    console.log(`\n${N.toLocaleString()} identities: generated in ${((performance.now() - started) / 1000).toFixed(1)}s, ${(statSync(path).size / 1e6).toFixed(0)} MB on disk\n`);
    // Measured in a process of its own, so the memory is the indexer's and not the generator's.
    const run = spawnSync(process.execPath, ["--expose-gc", "--import", "tsx", fileURLToPath(import.meta.url), "measure", String(N), path], { stdio: "inherit" });
    process.exitCode = run.status ?? 1;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
} else {
  await measure(file);
}

/** The log and the advisories, written the way the indexer writes them. */
function generate(path: string): void {
  const log = new EventLog(path, { chainId: CHAIN, adapter: ADAPTER, fromBlock: 0n });
  const store = new ProjectionStore(CHAIN, ADAPTER);
  const ingester = new Ingester({} as PublicClient, store, ADAPTER, 0n, 10_000n, "l2", { log });
  let block = 1000;
  let batch: StoredEvent[] = [];
  const flush = () => {
    if (!batch.length) return;
    const last = batch.at(-1)!;
    log.append(batch, { number: last.blockNumber, hash: last.blockHash });
    batch = [];
  };
  const put = (eventName: string, args: Record<string, unknown>, logIndex: number) => {
    batch.push({ blockNumber: BigInt(block), blockHash: hex(block, 64), logIndex, eventName, blockTimestamp: 1_700_000_000 + block * 2, args, transactionHash: hex(block * 4 + logIndex, 64) } as StoredEvent);
    if (batch.length >= 2000) flush();
  };
  // Collections: three hold a tenth of the registry each, the rest 200 apiece.
  const big = Math.floor(N / 10);
  const collectionOf = (i: number) => (i < big * 3 ? { bound: address(1000 + Math.floor(i / big)), tokenId: BigInt(i % big) } : { bound: address(2000 + Math.floor((i - big * 3) / 200)), tokenId: BigInt((i - big * 3) % 200) });
  const ubids: Hex[] = [];
  for (let i = 0; i < N; i++) {
    const { bound, tokenId } = collectionOf(i);
    const ubid = computeUbid(CHAIN, ADAPTER, Standard.ERC721, bound, tokenId);
    ubids.push(ubid);
    put("CounterfactualAgentRegistered", { standard: Standard.ERC721, boundAddress: bound, tokenId, ubid, emitter: address(7), agentURI: `https://example.com/agent/${i}.json`, metadata: [{ metadataKey: "name", metadataValue: hex(0x616263, 6) }] }, 0);
    // Half are rated by one of 5,000 addresses; every tenth is starred by the busy one.
    const said = (attester: Address, type: number, data: Hex, logIndex: number) => {
      const variant = hex(0, 64);
      put("Attested", { attester, attestationType: type, ubid, attestationId: computeAttestationId(CHAIN, ADAPTER, attester, ubid, type, BigInt(block), variant, data), variant, data }, logIndex);
    };
    if (i % 2 === 0) said(address(100_000 + (i % 5000)), AttestationType.RATING, "0x5a", 1);
    if (i % 10 === 0) said(BUSY, AttestationType.STAR, "0x01", 2);
    block++;
  }
  flush();
  ingester.replay();
  const advisories = new AdvisoryStore(log.connection);
  const holders = new Map<Hex, HolderFact>();
  const cards = new Map<Hex, CardFact>();
  const at = Date.now();
  ubids.forEach((ubid, i) => {
    holders.set(ubid, { holder: i % Math.max(1, Math.floor(N / 400)) === 0 ? WHALE : address(50_000 + (i % 20_000)), ownerless: false, at });
    cards.set(ubid, { key: "bench", card: { image: `https://example.com/${i}.png`, name: `Agent ${i}`, description: "d".repeat(200), source: "token" }, at, sources: { tokenUri: `https://example.com/${i}.json`, agentUri: null } });
  });
  advisories.write({ holders, cards });
  log.close();
}

async function measure(path: string): Promise<void> {
  const gc = (globalThis as { gc?: () => void }).gc;
  const memory = () => {
    gc?.();
    const m = process.memoryUsage();
    return { heap: Math.round(m.heapUsed / 1e6), rss: Math.round(m.rss / 1e6) };
  };
  const rows: [string, string][] = [];
  const row = (what: string, value: string) => rows.push([what, value]);
  const ms = (from: number) => `${(performance.now() - from).toFixed(0)} ms`;
  const before = memory();

  // ---- starting: what a restart, a deploy and a reorg each cost before a page is answered
  let t = performance.now();
  const log = new EventLog(path, { chainId: CHAIN, adapter: ADAPTER, fromBlock: 0n });
  const store = new ProjectionStore(CHAIN, ADAPTER);
  const ingester = new Ingester({} as PublicClient, store, ADAPTER, 0n, 10_000n, "l2", { log });
  const events = ingester.replay();
  row(`fold the log (${events.toLocaleString()} events)`, ms(t));
  const t2 = performance.now();
  const advisories = new AdvisoryStore(log.connection);
  const views = new ViewCache(store, {} as PublicClient, { eventOnly: true, batch: 10, concurrency: 1 }, advisories);
  row("load the advisories", ms(t2));
  // The identities table: built on the first start (and after a crash or a reorg), trusted after that.
  const stamp = () => `${log.count()}:${log.checkpoint()?.number ?? ""}`;
  const model = () => new ReadModel(log.connection, store, (id) => views.holder(id), (o) => log.blockTimestamp(o.blockNumber), (id) => views.searchText(id), stamp);
  const t3 = performance.now();
  model().ready();
  row("build the identities table (first start only)", ms(t3));
  const t4 = performance.now();
  const readModel = model();
  followHolders(advisories, readModel);
  readModel.ready();
  row("check the identities table (every start)", ms(t4));
  row("start, in all (a start after the first)", `${(performance.now() - t - (t4 - t3)).toFixed(0)} ms`);
  const after = memory();
  row("memory held after start", `${after.heap - before.heap} MB heap, ${after.rss} MB in all`);

  // ---- answering: each is one request, alone, on the one thread
  const chain = { slug: "base", label: "Base", store, views, readModel, chainId: CHAIN, adapter: ADAPTER, log, timeOf: (o: { blockNumber: bigint }) => log.blockTimestamp(o.blockNumber), status: () => ({ state: "live", syncedTo: null, head: null, lastSyncAt: null, error: null }) } as unknown as ApiChain;
  const ask = async (label: string, path: string) => {
    await handleApi([chain], path); // once to warm what a running process has warm
    const runs: number[] = [];
    let size = 0;
    for (let i = 0; i < 5; i++) {
      t = performance.now();
      size = (await handleApi([chain], path)).body.length;
      runs.push(performance.now() - t);
    }
    runs.sort((a, b) => a - b);
    row(label, `${runs[2].toFixed(runs[2] < 10 ? 1 : 0)} ms, ${size < 10_240 ? `${size} B` : `${Math.round(size / 1024)} KB`}`);
  };
  const some = [...store.identities.keys()][Math.floor(store.identities.size / 2)];
  await ask("overview (every tab, every 12 s)", "overview");
  await ask("identities, first page", "identities");
  await ask("identities, page 400", "identities?offset=10000");
  await ask("identities by name", "identities?sort=name");
  await ask("identities by stars", "identities?sort=stars");
  await ask("identities matching a name", "identities?q=agent%2019");
  await ask("one collection's identities", `identities?bound=${address(1000)}`);
  await ask("one collection by token id", `identities?bound=${address(1000)}&sort=tokenId`);
  await ask("minted identities only", "identities?registration=registered");
  await ask("one identity", `identity/${some}`);
  await ask("search, no hit", "search?q=zzz");
  await ask("collections", "collections");
  await ask("attestations, first page", "attestations");
  await ask("address holding hundreds", `address/${WHALE}`);
  await ask("address with thousands of statements", `address/${BUSY}`);
  await ask("stats overview", "stats/overview?chain=base");
  await ask("stats projects", "stats/projects?chain=base");

  const width = Math.max(...rows.map(([what]) => what.length));
  for (const [what, value] of rows) console.log(`  ${what.padEnd(width)}  ${value}`);
  console.log();
  log.close();
}
