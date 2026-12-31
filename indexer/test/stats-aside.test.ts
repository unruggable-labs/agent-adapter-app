import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Address, Hex, PublicClient } from "viem";
import { AdvisoryStore } from "../src/advisories.js";
import { EventLog, type StoredEvent } from "../src/eventlog.js";
import { ProjectionStore } from "../src/projection.js";
import { followHolders, ReadModel } from "../src/readmodel.js";
import { openChain, reportStatus } from "../src/reader.js";
import type { ChainStatus } from "../src/runtime.js";
import { handleApi } from "../src/service.js";
import { startStatsThread } from "../src/stats-aside.js";
import { AttestationType, computeAttestationId, computeUbid, Standard } from "../src/ubid.js";
import { ViewCache } from "../src/views.js";

const CHAIN = 31337n;
const ADAPTER = "0x9fe46736679d2d9a65f0992f2272de9f3c7fa6e0" as Address;
const PUNKS = "0xcf7ed3acca5a467e9e704c703e8d87f634fb0fc9" as Address;
const ALICE = "0x70997970c51812dc3a010c7d01b50e0d17dc79c8" as Address;
const BOB = "0x3c44cdddb6a900fa2b585dd299e03d12fa4293bc" as Address;
const ZERO32 = `0x${"00".repeat(32)}` as Hex;
const DAY = 86400;
const T0 = Date.UTC(2026, 8, 1) / 1000;
const h = (n: number) => `0x${n.toString(16).padStart(64, "0")}` as Hex;

/** A chain's file as the indexing process leaves it: the event log, the tables, the advisories, its status. */
function chainFile(dir: string, slug: string) {
  const path = join(dir, `${slug}.sqlite`);
  const log = new EventLog(path, { chainId: CHAIN, adapter: ADAPTER, fromBlock: 1n });
  const store = new ProjectionStore(CHAIN, ADAPTER);
  const events: StoredEvent[] = [];
  let block = 0;
  const push = (day: number, eventName: string, args: Record<string, unknown>) => {
    block++;
    events.push({ blockNumber: BigInt(block), logIndex: 0, blockHash: h(block), blockTimestamp: T0 + day * DAY + 3600, eventName, args });
  };
  const u = (tokenId: bigint) => computeUbid(CHAIN, ADAPTER, Standard.ERC721, PUNKS, tokenId);
  for (const [day, token] of [[0, 1n], [0, 2n], [1, 3n], [3, 4n]] as const) push(day, "CounterfactualAgentRegistered", { ubid: u(token), boundAddress: PUNKS, tokenId: token, standard: Standard.ERC721, emitter: ALICE, agentURI: null, metadata: [] });
  push(3, "AgentBound", { agentId: 7n, standard: Standard.ERC721, boundAddress: PUNKS, tokenId: 1n, registeredBy: BOB });
  const say = (day: number, attester: Address, type: AttestationType, data: Hex) =>
    push(day, "Attested", { attester, attestationType: type, ubid: u(1n), attestationId: computeAttestationId(CHAIN, ADAPTER, attester, u(1n), type, BigInt(block + 1), ZERO32, data), variant: ZERO32, data });
  say(4, ALICE, AttestationType.STAR, "0x01");
  say(4, BOB, AttestationType.RATING, "0x50");
  push(5, "CounterfactualAgentWalletSet", { ubid: u(2n), boundAddress: PUNKS, tokenId: 2n, standard: Standard.ERC721, emitter: ALICE, newWallet: BOB });
  push(5, "WalletUBIDSet", { account: BOB, setBy: BOB, ubid: u(2n), standard: Standard.ERC721, boundAddress: PUNKS, tokenId: 2n });
  log.append(events, { number: BigInt(block), hash: h(block), timestamp: T0 + 5 * DAY + 3600 });
  for (const ev of events) store.apply(ev);
  const views = new ViewCache(store, {} as PublicClient, {}, new AdvisoryStore(log.connection));
  const model = new ReadModel(log.connection, store, (id) => views.holder(id), (o) => T0 + Number(o.blockNumber), views, () => `${events.length}`);
  followHolders(views.advisories, model);
  model.flush();
  const status: ChainStatus = { state: "live", syncedTo: String(block), head: String(block), lastSyncAt: 5, error: null };
  reportStatus(path, status, []);
  return { path, info: { slug, label: slug, chainId: CHAIN, adapter: ADAPTER } };
}

describe("stats on a thread of their own", () => {
  it("answers what the process itself answers, and the process answers when the thread can't", async () => {
    const dir = mkdtempSync(join(tmpdir(), "adapter-stats-aside-"));
    const made = chainFile(dir, "alpha");
    const chain = openChain(made.info, made.path);
    const aside = startStatsThread({ dataDir: dir, gatewayCacheBytes: 1024 ** 3, staleMs: 0, chains: [made] });
    try {
      const q = `from=${T0}&to=${T0 + 10 * DAY}`;
      const paths = [`stats/page?bucket=day&${q}`, `stats/overview?${q}`, `stats/series?metric=verifiedWallets&bucket=day&${q}`, `stats/projects?${q}`, `stats/projects?format=csv&${q}`, `stats/series?metric=nope&${q}`, `stats/page?bucket=year&${q}`, "stats/nothing"];
      // `generatedAt` is the second the answer was made, the one thing two of them needn't share.
      const without = (r: { status: number; body: string; type?: string }) => ({ ...r, body: r.body.replace(/"generatedAt":\d+/g, '"generatedAt":0') });
      const here = new Map<string, unknown>();
      for (const path of paths) here.set(path, without(await handleApi([chain], path)));
      expect(JSON.parse((here.get(paths[0]) as { body: string }).body)).toMatchObject({ overview: { totals: { identities: 4, registered: 1, attestations: 2 } }, projects: { total: 1, items: [{ address: PUNKS, stars: 1, ratingAverage: 80, verifiedWallets: 1 }] } });

      // Through the thread: the same answers, the errors too.
      await expect.poll(() => aside.has("alpha"), { timeout: 20_000 }).toBe(true);
      let asked = 0;
      chain.statsAside = (sub) => (asked++, aside.ask("alpha", sub));
      for (const path of paths) expect(without(await handleApi([chain], path)), path).toEqual(here.get(path));
      expect(asked).toBe(paths.length);
      expect(aside.has("beta")).toBe(false);
      await expect(aside.ask("beta", "stats/overview")).rejects.toThrow();

      // The thread gone: the process works the answer out itself, as before there was one.
      await aside.stop();
      expect(aside.has("alpha")).toBe(false);
      for (const path of paths) expect(without(await handleApi([chain], path)), path).toEqual(here.get(path));
      expect(asked).toBe(paths.length * 2);
    } finally {
      await aside.stop();
      chain.db?.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 40_000);
});
