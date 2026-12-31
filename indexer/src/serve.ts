import cluster from "node:cluster";
import { RpcBudget } from "./rpc-budget.js";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createPublicClient, http, type Address, type PublicClient } from "viem";
import { base, mainnet, robinhood, sepolia } from "viem/chains";
import { EventLog } from "./eventlog.js";
import { configureGatewayCache } from "./gateway.js";
import { configurePictures } from "./pictures.js";
import { Ingester } from "./ingest.js";
import { ProjectionStore } from "./projection.js";
import { ChainRuntime } from "./runtime.js";
import { startServer, type ServedChain } from "./server.js";
import { existsSync } from "node:fs";
import { openChain, type ChainFile } from "./reader.js";
import { startStatsThread } from "./stats-aside.js";

/**
 * The indexer for public chains. The local devnet is served by `run-demo.ts --serve` (it deploys
 * the stack it indexes); this entrypoint points at already-deployed adapters.
 *
 *   npm run serve:sepolia
 *   npx tsx src/serve.ts robinhood            one chain, on its own port
 *   npx tsx src/serve.ts robinhood base       several chains in one process, on HUB_PORT (8792)
 *   npx tsx src/serve.ts hub                  the mainnets: HUB_NETWORKS, default robinhood,base,mainnet
 *
 * One chain is a chain's own site; several are the multichain explorer at adapterscan.com, which
 * also answers for each chain's own hostname with that chain alone (server.ts). In the hub a
 * chain with no cutover block (a new chain before its v0.0.17 upgrade) is skipped and said so;
 * on its own it refuses to start. A bad RPC (wrong chain, capped log ranges) stops the process
 * either way, with the fix in one line.
 *
 * Ports: sepolia 8788, mainnet 8789, base 8790, robinhood 8791, the hub 8792.
 *
 * Each chain's event log is kept in `data/<network>.sqlite` (ADAPTER_DATA_DIR overrides the
 * directory), so a restart folds from the file and asks the chain only for what came after. The
 * file is a copy of the chain: delete it to re-index. Only one process may have a chain's file
 * open: run a chain in the hub or on its own, not both.
 */
const NETWORKS = {
  sepolia: {
    chain: sepolia,
    chainId: 11155111n,
    rpcUrl: process.env.SEPOLIA_RPC_URL ?? "https://gateway.tenderly.co/public/sepolia",
    adapter: "0x7621630cB63a73a194f45A3E6801B8C6A7eC2f92" as Address, // the Safe-owned proxy
    // v0.0.17 was installed 2026-09-08; preflight rehearsal block. Events before the upgrade
    // are old-ABI/old-scheme history and MUST NOT be re-keyed into this namespace, so the
    // cutover doubles as the backfill start.
    fromBlock: 11_661_779n,
    port: 8788,
    pollMs: 12_000,
    host: "testnet.adapterscan.com",
    testnet: true,
  },
  mainnet: {
    chain: mainnet,
    chainId: 1n,
    rpcUrl: process.env.MAINNET_RPC_URL ?? "https://ethereum-rpc.publicnode.com",
    adapter: "0xde152AfB7db5373F34876E1499fbD893A82dD336" as Address, // the mainnet proxy
    // History from the proxy's deployment (0xf4d34051…f519). Unlike Sepolia's, the implementations
    // before v0.0.17 registered agents with the same events and the same binding hash (checked
    // against bindingHashOf), so their registrations are live agents and are indexed (SPEC H-1). Upgraded to v0.0.17 in 0xd94bed0c…3470 (Safe nonce 3); the
    // earlier events are marked as the older implementation's (ProjectionStore.upgradeBlock).
    fromBlock: process.env.MAINNET_FROM_BLOCK ? BigInt(process.env.MAINNET_FROM_BLOCK) : 24_821_152n,
    upgradeBlock: 26_285_388n,
    port: 8789,
    pollMs: 12_000,
  },
  base: {
    chain: base,
    chainId: 8453n,
    // PublicNode, as elsewhere: mainnet.base.org answers a handful of calls and then 429s.
    rpcUrl: process.env.BASE_RPC_URL ?? "https://base-rpc.publicnode.com",
    adapter: "0x270d25D2c59A8bcA1B0f40ad95fF7806c0025c27" as Address, // the Base proxy
    // History from the proxy's deployment, for the same reason as Ethereum's (checked on a sample).
    // One counterfactual claim from then hashed its UBID the old way and is dropped (SPEC H-1).
    // Upgraded to v0.0.17 in 0x148b82c7…0626 (Safe nonce 1), marked as Ethereum's is.
    fromBlock: process.env.BASE_FROM_BLOCK ? BigInt(process.env.BASE_FROM_BLOCK) : 44_347_671n,
    upgradeBlock: 52_991_843n,
    port: 8790,
    host: "base.adapterscan.com",
    // 2 s blocks, so a poll covers ~15. 30 s keeps the poll under 3k calls a day, for when
    // BASE_RPC_URL in /etc/adapter.env points at a dedicated, metered endpoint.
    pollMs: 30_000,
  },
  robinhood: {
    chain: robinhood,
    chainId: 4663n,
    // The public endpoint is rate-limited; ROBINHOOD_RPC_URL in /etc/adapter.env for a dedicated one.
    rpcUrl: process.env.ROBINHOOD_RPC_URL ?? "https://rpc.mainnet.chain.robinhood.com",
    adapter: "0x000000009d62675362a58911e3f32FEcf46F5E18" as Address, // deployed at v0.0.17
    // Fresh v0.0.17 deployment: the block the proxy's code first appeared in is the start.
    fromBlock: 75_810_067n,
    port: 8791,
    host: "robinhood.adapterscan.com",
    // 100 ms blocks, so a poll covers ~300 of them. The dedicated RPC is metered: a poll is
    // three calls (latest header, checkpoint check, logs), and 30 s keeps that under 10k a day.
    pollMs: 30_000,
    // Arbitrum Orbit: block.number inside a contract is the parent chain's block. Attestation
    // ids are hashed with it, so the ingester reads each block's l1BlockNumber.
    blockNumbers: "arbitrum" as const,
  },
} as const;

type NetworkName = keyof typeof NETWORKS;
const HUB_PORT = Number(process.env.HUB_PORT ?? 8792);
const LABELS: Record<NetworkName, string> = { sepolia: "Sepolia", mainnet: "Ethereum", base: "Base", robinhood: "Robinhood Chain" };

/**
 * `serve.ts api <hub | network…>`: answer requests for these chains from their files, and nothing
 * else - no fold, no worker, no RPC (reader.ts). The indexing process (`serve.ts <hub | network…>`)
 * writes the files. This one takes the public port; with ADAPTER_SPLIT=1 the indexing process
 * steps off it, to the same port + 100, where its own health can still be asked.
 */
const SPLIT = process.env.ADAPTER_SPLIT === "1";
const INDEXER_PORT_OFFSET = 100;

async function main() {
  const api = process.argv[2] === "api";
  const args = process.argv.slice(api ? 3 : 2);
  const hub = args.length === 1 && args[0] === "hub";
  const names = (hub ? (process.env.HUB_NETWORKS ?? "robinhood,base,mainnet").split(",").map((n) => n.trim()) : args.length ? args : ["sepolia"]) as NetworkName[];
  for (const n of names) if (!NETWORKS[n]) throw new Error(`unknown network ${n}; known: ${Object.keys(NETWORKS).join(", ")}`);
  const several = hub || names.length > 1;

  const dataDir = process.env.ADAPTER_DATA_DIR ?? fileURLToPath(new URL("../data", import.meta.url));
  mkdirSync(dataDir, { recursive: true });
  if (api) {
    // Several processes on the one port (API_WORKERS): each reads the files for itself, so a
    // slow answer holds up its own process and not the site, and there are that many threads.
    if (apiWorkers() > 1 && cluster.isPrimary) return superviseWorkers(apiWorkers());
    return serveFiles(names, several, dataDir);
  }
  configureGatewayCache(join(dataDir, "cache"), gatewayCacheBytes()); // ipfs/ar content, under its address
  configurePictures(join(dataDir, "pictures")); // our small copy of every picture shown (pictures.ts)

  // Fail closed until an operator explicitly sets a spending boundary.
  // The request ledger. Processes that share a file share a count, which is what the mainnets
  // want (one allowance, however many processes index them). The testnet is counted on its own:
  // it has its own RPC and its own, smaller limits, and when it shared the mainnets' file their
  // requests were held against those limits - it stopped indexing every afternoon, having made
  // 2,700 of its 12,000 requests, because the mainnets had made the other 9,800.
  const ledger = names.every((n) => "testnet" in NETWORKS[n] && NETWORKS[n].testnet) ? "rpc-usage-testnet.sqlite" : "rpc-usage.sqlite";
  const budget = new RpcBudget(join(dataDir, ledger), Number(process.env.RPC_DAILY_REQUEST_LIMIT ?? 0), Number(process.env.RPC_MINUTE_REQUEST_LIMIT ?? 120), Date.now, {
    enrichment: { daily: Number(process.env.RPC_ENRICHMENT_DAILY_LIMIT ?? 0), minute: Number(process.env.RPC_ENRICHMENT_MINUTE_LIMIT ?? 0) },
    maintenance: { daily: Number(process.env.RPC_MAINTENANCE_DAILY_LIMIT ?? 0), minute: Number(process.env.RPC_MAINTENANCE_MINUTE_LIMIT ?? 0) },
  }, process.env.RPC_READS_UNTIL ? Date.parse(process.env.RPC_READS_UNTIL) : undefined, Number(process.env.RPC_MIN_GAP_MS ?? 0));
  const chains: ChainRuntime[] = [];
  const failed: { slug: string; error: string }[] = [];
  for (const name of names) {
    const net = NETWORKS[name];
    if (net.fromBlock === null) {
      const fix = `Set ${name.toUpperCase()}_FROM_BLOCK to the block the v0.0.17 upgrade landed in; older events must not be indexed.`;
      if (!several) throw new Error(`${name}: no cutover block. ${fix}`);
      console.log(`[${name}] not indexed yet: no cutover block. ${fix}`);
      continue;
    }
    try {
      chains.push(await boot(name, net.fromBlock, dataDir, budget));
    } catch (e) {
      // One chain's file being locked, mismatched or unreadable is that chain's problem: the
      // others serve, and the health answer names this one until someone fixes it.
      if (!several) throw e;
      const error = e instanceof Error ? e.message.split("\n")[0] : String(e);
      console.error(`[${name}] COULD NOT START, serving without it: ${error}`);
      console.error(e);
      failed.push({ slug: name, error });
    }
  }
  if (chains.length === 0) throw new Error(`none of ${names.join(", ")} can be indexed${failed.length ? `: ${failed.map((f) => `${f.slug} (${f.error})`).join("; ")}` : " yet"}`);

  const port = (several ? HUB_PORT : NETWORKS[names[0]].port) + (SPLIT ? INDEXER_PORT_OFFSET : 0);
  startServer(chains, port, { failed, dataDir });
  console.log(`${SPLIT ? "Indexing" : "API + UI for"} ${chains.map((c) => c.slug).join(", ")} on http://127.0.0.1:${port}${SPLIT ? " (the API is another process, on the public port)" : ""}`);
}

/** The serving-only process: each chain opened from its file. A chain whose file isn't there yet is served without and named. */
/** API_WORKERS: how many processes answer requests for an instance. 1 unless set. */
function apiWorkers(): number {
  const raw = process.env.API_WORKERS ?? "1";
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 16) throw new Error(`API_WORKERS must be a whole number from 1 to 16 (got "${raw}")`);
  return n;
}

/**
 * The process systemd started, when there are to be several: it answers nothing itself. It starts
 * the workers, which share the port (the kernel hands each connection to one of them), starts
 * another when one dies, and takes them down with it. A worker that dies at once, again and
 * again, is a fault no restart mends: after five in a minute this stops, and systemd says so.
 */
function superviseWorkers(count: number): void {
  const deaths: number[] = [];
  let stopping = false;
  for (let i = 0; i < count; i++) cluster.fork();
  cluster.on("exit", (worker, code, signal) => {
    if (stopping) return;
    const now = Date.now();
    deaths.push(now);
    while (deaths.length && now - deaths[0] > 60_000) deaths.shift();
    console.error(`API worker ${worker.process.pid} ended (${signal ?? code}); ${deaths.length > 5 ? "too many in a minute, stopping" : "starting another"}`);
    if (deaths.length > 5) process.exit(1);
    cluster.fork();
  });
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.on(signal, () => {
      stopping = true;
      for (const w of Object.values(cluster.workers ?? {})) w?.kill(signal);
      // 143 is what systemd takes for a clean stop (SuccessExitStatus in the unit).
      setTimeout(() => process.exit(signal === "SIGTERM" ? 143 : 130), 3000).unref();
      cluster.disconnect(() => process.exit(signal === "SIGTERM" ? 143 : 130));
    });
  }
  console.log(`${count} API workers`);
}

function serveFiles(names: NetworkName[], several: boolean, dataDir: string): void {
  // The cache and the pictures are the indexing process's to keep: this one reads them, and looks for what was saved since it started.
  configureGatewayCache(join(dataDir, "cache"), gatewayCacheBytes(), false);
  configurePictures(join(dataDir, "pictures"), { savedElsewhere: true });
  const chains: ServedChain[] = [];
  const opened: { info: ChainFile; path: string }[] = [];
  const failed: { slug: string; error: string }[] = [];
  for (const name of names) {
    const net = NETWORKS[name];
    const path = join(dataDir, `${name}.sqlite`);
    try {
      if (net.fromBlock === null) continue;
      if (!existsSync(path)) throw new Error(`${path} isn't there yet: the indexing process makes it`);
      const info: ChainFile = {
        slug: name, label: LABELS[name], host: "host" in net ? net.host : undefined, testnet: "testnet" in net ? net.testnet : false, chainId: net.chainId, adapter: net.adapter,
        upgradeBlock: "upgradeBlock" in net && net.upgradeBlock > net.fromBlock ? net.upgradeBlock : null,
      };
      chains.push(openChain(info, path));
      opened.push({ info, path });
    } catch (e) {
      const error = e instanceof Error ? e.message.split("\n")[0] : String(e);
      console.error(`[${name}] CAN'T BE SERVED, carrying on without it: ${error}`);
      failed.push({ slug: name, error });
    }
  }
  if (chains.length === 0) throw new Error(`none of ${names.join(", ")} can be served${failed.length ? `: ${failed.map((f) => `${f.slug} (${f.error})`).join("; ")}` : ""}`);
  const port = several ? HUB_PORT : NETWORKS[names[0]].port;
  // The stats on a thread of their own, so a count over a whole event log holds up nothing else (stats-aside.ts). STATS_THREAD=0 turns it off.
  let statsThread: (() => boolean) | undefined;
  if (process.env.STATS_THREAD !== "0") {
    const aside = startStatsThread({ dataDir, gatewayCacheBytes: gatewayCacheBytes(), staleMs: 30 * 60_000, chains: opened }, { log: (line) => console.log(line) });
    for (const c of chains) c.statsAside = (sub) => aside.ask(c.slug, sub);
    statsThread = () => chains.every((c) => aside.has(c.slug));
  }
  startServer(chains, port, { failed, dataDir, keepAnswers: true, workers: apiWorkers(), statsThread });
  console.log(`API + UI for ${chains.map((c) => c.slug).join(", ")} on http://127.0.0.1:${port}, from their files`);
}

/** GATEWAY_CACHE_MAX_GB: the most disk the ipfs/ar cache may take before its oldest documents go. 10 unless set. */
function gatewayCacheBytes(): number {
  const raw = process.env.GATEWAY_CACHE_MAX_GB ?? "10";
  const n = Number(raw);
  if (raw.trim() === "" || !Number.isFinite(n) || n <= 0) throw new Error(`GATEWAY_CACHE_MAX_GB must be a number of gigabytes above 0 (got "${raw}")`);
  return n * 1024 ** 3;
}

/** Enrichment is opt-in; enabling indexing alone never bootstraps every existing profile. */
function enrichmentMode(): "off" | "events" | "bulk" {
  const mode = process.env.ENRICHMENT_MODE ?? "off";
  if (mode !== "off" && mode !== "events" && mode !== "bulk") throw new Error("ENRICHMENT_MODE must be off, events or bulk");
  return mode;
}

/** Out-of-date cards read again per hour, per chain, when the worker is idle. Off unless set. */
function cardBackfillPerHour(): number {
  const raw = process.env.CARD_BACKFILL_PER_HOUR ?? "0";
  const n = Number(raw);
  if (raw.trim() === "" || !Number.isFinite(n) || n < 0) throw new Error(`CARD_BACKFILL_PER_HOUR must be a number of cards per hour, 0 or more (got "${raw}")`);
  return n;
}

/**
 * REREAD_HOLDERS=<label>: read every record's holder again, once. The label (the date it was asked
 * for) is remembered per chain, so leaving the setting in place does nothing more; a new label
 * asks again. Unset or empty: never.
 */
function rereadHolders(): string | undefined {
  const raw = (process.env.REREAD_HOLDERS ?? "").trim();
  if (raw === "") return undefined;
  if (!/^[A-Za-z0-9._-]{1,40}$/.test(raw)) throw new Error(`REREAD_HOLDERS must be a short label such as a date, 2026-12-21 (got "${raw}")`);
  return raw;
}

/** One chain up to the point of serving: the RPC checked, the stored log folded. Its first sync starts with the server. */
async function boot(name: NetworkName, fromBlock: bigint, dataDir: string, budget: RpcBudget): Promise<ChainRuntime> {
  const net = NETWORKS[name];
  console.log(`[${name}] adapter ${net.adapter} from block ${fromBlock}${"upgradeBlock" in net ? ` (v0.0.17 from ${net.upgradeBlock})` : ""} via configured RPC`);
  const client = createPublicClient({ chain: net.chain, transport: http(net.rpcUrl, { fetchFn: budget.fetch(name), retryCount: 0 }) }) as PublicClient;
  const offline = process.env.ADAPTER_OFFLINE === "1" || budget.dailyLimit === 0;

  const upgradeBlock = "upgradeBlock" in net && net.upgradeBlock > fromBlock ? net.upgradeBlock : null;
  const store = new ProjectionStore(net.chainId, net.adapter, upgradeBlock);
  const log = new EventLog(join(dataDir, `${name}.sqlite`), { chainId: net.chainId, adapter: net.adapter, fromBlock, upgradeBlock });
  const ingester = new Ingester(client, store, net.adapter, fromBlock, 10_000n, "blockNumbers" in net ? net.blockNumbers : "l2", {
    log,
    onReorg: (r) => console.warn(`[${name}] Reorg: the chain dropped block ${r.previousHead}; rewound to ${r.fork}, ${r.droppedEvents} events refolded away`),
  });
  const replayed = ingester.replay();
  if (replayed > 0 || log.checkpoint()) console.log(`[${name}] Loaded ${replayed} events from ${log.path}, synced to block ${log.checkpoint()?.number}`);
  return new ChainRuntime({
    slug: name,
    label: LABELS[name],
    host: "host" in net ? net.host : undefined,
    testnet: "testnet" in net ? net.testnet : false,
    store,
    client,
    adapter: net.adapter,
    ingester,
    log,
    pollMs: Math.max(60_000, net.pollMs),
    enrichmentMode: enrichmentMode(),
    cardBackfillPerHour: cardBackfillPerHour(),
    rereadHolders: rereadHolders(),
    timestampBackfill: process.env.BACKFILL_TIMESTAMPS === "1",
    beforeSync: () => preflight(client, net.chainId),
    // A full-history verification is expensive maintenance, never an automatic startup job.
    verifyFrom: process.env.VERIFY_BACKFILL === "1" ? fromBlock : undefined,
    offline,
    rpcBudget: () => budget.snapshot(),
  });
}

/** Validate the configured chain in the background, so upstream outages don't take the cached API down. */
async function preflight(client: ReturnType<typeof createPublicClient>, chainId: bigint) {
  const actual = BigInt(await client.getChainId());
  if (actual !== chainId) throw new Error(`Configured RPC is chain ${actual}, not ${chainId}. Fix the *_RPC_URL in /etc/adapter.env.`);
}

// A promise nobody caught (a timer's work, a fire-and-forget read) is logged and the process
// carries on: one failed background step is not a reason to stop serving three chains. An
// exception nobody caught leaves state unknown, so that one is logged and the process restarts.
process.on("unhandledRejection", (reason) => {
  console.error("Unhandled rejection (carrying on):", reason);
});
process.on("uncaughtException", (err) => {
  console.error("Uncaught exception (exiting for a clean restart):", err);
  process.exit(1);
});

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
