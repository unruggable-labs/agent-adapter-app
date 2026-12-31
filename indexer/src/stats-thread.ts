/**
 * The thread the stats are worked out on (stats-aside.ts starts it). An API process answers every
 * request on one thread, and a stats answer is a count over a chain's whole event log: a second
 * and a half of Ethereum's each time the log changed, during which that process answered nothing
 * else. Here it holds up only other stats.
 *
 * It opens each chain's file for itself, as the process does, and answers a stats request with
 * the same code: `handleApi` for the one chain. The facts read from the log and the answers kept
 * (service.ts keptStats) are this thread's own.
 */
import { parentPort, workerData } from "node:worker_threads";
import { join } from "node:path";
import { configureGatewayCache } from "./gateway.js";
import { configurePictures } from "./pictures.js";
import { openChain, type ChainFile } from "./reader.js";
import { handleApi, statsKeeping, type ApiChain } from "./service.js";

export interface StatsThreadData {
  dataDir: string;
  gatewayCacheBytes: number;
  staleMs: number;
  chains: { info: ChainFile; path: string }[];
}
export interface StatsAsk { id: number; slug: string; sub: string }

const data = workerData as StatsThreadData;
// The same as the process this belongs to (serve.ts serveFiles): a picture is our own copy of it once that is saved.
configureGatewayCache(join(data.dataDir, "cache"), data.gatewayCacheBytes, false);
configurePictures(join(data.dataDir, "pictures"), { savedElsewhere: true });
statsKeeping.staleMs = data.staleMs;

const chains = new Map<string, ApiChain>();
for (const c of data.chains) {
  try {
    chains.set(c.info.slug, openChain(c.info, c.path));
  } catch {
    // A chain that can't be opened here is answered by the process itself (stats-aside.ts falls back).
  }
}

parentPort!.on("message", (ask: StatsAsk) => {
  const chain = chains.get(ask.slug);
  if (!chain) return parentPort!.postMessage({ id: ask.id, error: `no ${ask.slug} here` });
  handleApi([chain], ask.sub).then(
    (answer) => parentPort!.postMessage({ id: ask.id, answer }),
    (e) => parentPort!.postMessage({ id: ask.id, error: e instanceof Error ? e.message : String(e) }),
  );
});
parentPort!.postMessage({ ready: [...chains.keys()] });
