/**
 * How many requests a running API answers, and how long each takes, with many asking at once.
 * Run by hand against a server, before and after a change to how requests are answered:
 *
 *   npm run loadtest -- http://127.0.0.1:8792                 every route below, 20 at a time, 8 s each
 *   npm run loadtest -- http://127.0.0.1:8792 50 15           50 at a time, 15 s each
 *   npm run loadtest -- http://127.0.0.1:8792 20 8 /api/overview /api/identities?limit=25
 *
 * Run it on the box, against the API's own port: a request that didn't come through Caddy isn't
 * rate limited (ratelimit.ts), and there is no network in the numbers. Through Caddy
 * (https://adapterscan.com) it measures the whole path, HTTP cache included, but then it needs
 * `ADAPTER_API_KEY` in the environment or it is limited like any caller.
 *
 * It is real load on a live server: while it runs, the site is slower for everyone. Keep it
 * short. It only reads.
 *
 * Each route is asked on its own, so a slow one shows as itself and not as everyone's latency.
 * `req/s` is what was answered; the percentiles are how long an answer took from asking, queueing
 * behind the others included - which on a server with one thread is most of it.
 */

const [base = "http://127.0.0.1:8792", concurrencyArg = "20", secondsArg = "8", ...given] = process.argv.slice(2);
const concurrency = Math.max(1, Number(concurrencyArg) || 20);
const seconds = Math.max(1, Number(secondsArg) || 8);
const key = process.env.ADAPTER_API_KEY;
const headers: Record<string, string> = key ? { "x-adapterscan-key": key } : {};

async function json<T>(path: string): Promise<T> {
  const res = await fetch(base + path, { headers });
  if (!res.ok) throw new Error(`${path} answered ${res.status}`);
  return (await res.json()) as T;
}

/** The routes a visitor's browser asks for, with a real profile and collection from the server itself. */
async function routes(): Promise<string[]> {
  if (given.length) return given;
  const ids = await json<{ items: { ubid: string; chain: string; boundAddress: string }[] }>("/api/identities?limit=25");
  const one = ids.items[0];
  const now = Math.ceil(Date.now() / 3_600_000) * 3600;
  return [
    "/api/ready",
    "/api/overview",
    "/api/identities?limit=25",
    "/api/identities?limit=25&offset=5000",
    "/api/identities?limit=25&sort=stars",
    `/api/identity/${one.ubid}`,
    "/api/attestations?limit=25",
    "/api/collections?limit=60",
    `/api/collection/${one.boundAddress}?chain=${one.chain}`,
    "/api/search?q=agent",
    `/api/address/${one.boundAddress}`,
    "/api/ens",
    `/identity/${one.ubid}`,
    "/",
    `/api/stats/page?bucket=day&from=${now - 30 * 86400}&to=${now}&chain=${one.chain}`,
    `/api/stats/overview?from=${now - 30 * 86400}&to=${now}&chain=${one.chain}`,
    `/api/stats/series?metric=identities&bucket=day&from=${now - 30 * 86400}&to=${now}&chain=${one.chain}`,
  ];
}

async function run(path: string) {
  const times: number[] = [];
  let errors = 0;
  let bytes = 0;
  const statuses = new Map<number, number>();
  const until = Date.now() + seconds * 1000;
  const started = performance.now();
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      while (Date.now() < until) {
        const t = performance.now();
        try {
          const res = await fetch(base + path, { headers, redirect: "manual" });
          bytes += (await res.arrayBuffer()).byteLength;
          statuses.set(res.status, (statuses.get(res.status) ?? 0) + 1);
          if (res.status >= 400) errors++;
        } catch {
          errors++;
        }
        times.push(performance.now() - t);
      }
    }),
  );
  const took = (performance.now() - started) / 1000;
  times.sort((a, b) => a - b);
  const at = (p: number) => times[Math.min(times.length - 1, Math.floor(times.length * p))] ?? 0;
  return { path, rps: times.length / took, p50: at(0.5), p95: at(0.95), p99: at(0.99), max: times[times.length - 1] ?? 0, errors, kb: bytes / Math.max(1, times.length) / 1024, statuses };
}

const list = await routes();
console.log(`${base}  ${concurrency} at a time, ${seconds} s a route${key ? ", with our key" : ""}`);
console.log(`${"req/s".padStart(8)} ${"p50".padStart(7)} ${"p95".padStart(7)} ${"p99".padStart(7)} ${"max".padStart(7)} ${"kB".padStart(6)} ${"errors".padStart(6)}  route`);
for (const path of list) {
  const r = await run(path);
  const ms = (n: number) => `${n.toFixed(0)}ms`.padStart(7);
  const odd = [...r.statuses].filter(([s]) => s !== 200).map(([s, n]) => `${s}×${n}`).join(" ");
  console.log(`${r.rps.toFixed(1).padStart(8)} ${ms(r.p50)} ${ms(r.p95)} ${ms(r.p99)} ${ms(r.max)} ${r.kb.toFixed(1).padStart(6)} ${String(r.errors).padStart(6)}  ${path.length > 70 ? `${path.slice(0, 67)}...` : path}${odd ? `  (${odd})` : ""}`);
}

export {};
