/**
 * Stats worked out on a thread of their own (stats-thread.ts), so the thread that answers
 * everything else is never held by them. `ask` is given to a chain as `statsAside`; where it
 * can't answer - the thread is starting, has died, is taking too long - it rejects, and the
 * process works the answer out itself as it always did (service.ts).
 *
 * A thread that dies is started again, a few times; after that the process carries on without one.
 */
import { Worker } from "node:worker_threads";
import type { ApiResponse } from "./service.js";
import type { StatsAsk, StatsThreadData } from "./stats-thread.js";

export interface StatsAside {
  ask(slug: string, sub: string): Promise<ApiResponse>;
  /** Whether the thread is up and has this chain open. */
  has(slug: string): boolean;
  stop(): Promise<void>;
}

const RESTARTS = 5;
/** How long an answer may take before the process stops waiting and works it out itself. */
const PATIENCE_MS = 30_000;

export function startStatsThread(data: StatsThreadData, opts: { log?: (line: string) => void; patienceMs?: number } = {}): StatsAside {
  const log = opts.log ?? (() => {});
  const waiting = new Map<number, { resolve: (r: ApiResponse) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  let worker: Worker | null = null;
  let open = new Set<string>();
  let next = 1;
  let starts = 0;
  let stopped = false;

  const fail = (why: string) => {
    for (const [, w] of waiting) {
      clearTimeout(w.timer);
      w.reject(new Error(why));
    }
    waiting.clear();
  };

  const start = () => {
    if (stopped) return;
    starts++;
    // The thread registers the TypeScript loader for itself (stats-thread-boot.mjs says why), so it is given none of this process's arguments.
    const w = new Worker(new URL("./stats-thread-boot.mjs", import.meta.url), { workerData: data, execArgv: [] });
    worker = w;
    w.unref();
    w.on("message", (m: { ready?: string[]; id?: number; answer?: ApiResponse; error?: string }) => {
      if (m.ready) {
        open = new Set(m.ready);
        return;
      }
      const asked = m.id === undefined ? undefined : waiting.get(m.id);
      if (!asked) return;
      waiting.delete(m.id!);
      clearTimeout(asked.timer);
      if (m.answer) asked.resolve(m.answer);
      else asked.reject(new Error(m.error ?? "no answer"));
    });
    w.on("error", (e) => log(`Stats thread: ${e instanceof Error ? e.message : String(e)}`));
    w.on("exit", (code) => {
      if (worker !== w) return;
      worker = null;
      open = new Set();
      fail("the stats thread stopped");
      if (stopped) return;
      if (starts > RESTARTS) return log(`Stats thread stopped (${code}) ${starts} times: stats are worked out by the process itself from here on`);
      log(`Stats thread stopped (${code}), starting it again`);
      setTimeout(start, 1000).unref();
    });
  };
  start();

  return {
    has: (slug) => worker !== null && open.has(slug),
    ask(slug, sub) {
      const w = worker;
      if (!w || !open.has(slug)) return Promise.reject(new Error("the stats thread isn't up"));
      return new Promise((resolve, reject) => {
        const id = next++;
        const timer = setTimeout(() => {
          waiting.delete(id);
          reject(new Error("the stats thread took too long"));
        }, opts.patienceMs ?? PATIENCE_MS);
        timer.unref();
        waiting.set(id, { resolve, reject, timer });
        w.postMessage({ id, slug, sub } satisfies StatsAsk);
      });
    },
    async stop() {
      stopped = true;
      const w = worker;
      worker = null;
      fail("the stats thread was stopped");
      if (w) await w.terminate();
    },
  };
}
