import { createHash, timingSafeEqual } from "node:crypto";
import { statfsSync } from "node:fs";
import { getHeapStatistics } from "node:v8";
import type { ServedChain } from "./server.js";
import { handleApi } from "./service.js";
import { JOBS } from "./runtime.js";
import { prunedAt } from "./gateway.js";

/**
 * `/api/health`, for a monitor outside the box: is this actually working, not just reachable?
 * The shape is a cut-down `application/health+json`: an overall `status` (pass, warn or fail -
 * the worst of the checks), and one entry in `checks` for each thing the site needs in order to
 * be of use. 200 for pass and warn, 503 for fail. It needs the bearer token in HEALTH_TOKEN: the
 * detail here (what is stale, how full the disk is) is for us, not for whoever asks.
 *
 * The checks read what is already known - the chain's file, the indexing process's own record of
 * when it last succeeded - and make no request to an RPC or anywhere else: the allowance is for
 * indexing, and a poll's success is the evidence that the RPC answers.
 *
 * `/api/ready` (server.ts) is the plain yes or no the deploy waits on, and stays open.
 */

export type Status = "pass" | "warn" | "fail";

export interface Check {
  status: Status;
  /** How long the check took, for one that makes a call. */
  ms?: number;
  /** For background work: when it last succeeded, how long ago, and how long is too long. */
  lastSuccess?: string | null;
  ageSeconds?: number | null;
  maxAgeSeconds?: number;
  /** A short sentence, when the status isn't pass. */
  detail?: string;
}

export interface HealthBody {
  status: Status;
  /** The keys of every check that fails, comma separated, or "none": what the monitor alerts on and quotes. */
  failing: string;
  service: string;
  version: string;
  time: string;
  checks: Record<string, Check>;
}

export interface HealthOptions {
  /** Chains that could not start: each is a failed indexer. */
  failed?: { slug: string; error: string }[];
  dataDir?: string;
  /** How looking up a wallet's ENS names has gone (ens-names.ts), on the site that does it. */
  ownedNames?: { lastOkAt: number | null; failures: number; error: string | null; keyRejected?: boolean };
  /** Whether the thread the stats are worked out on is up (stats-aside.ts), where the process has one. */
  statsThread?: boolean;
  service: string;
  version: string;
  now?: () => number;
}

const POLL = JOBS.indexer;
const KEY_REJECTED = "enswhois rejected ENSWHOIS_API_KEY: it is being asked without a key, at 5 requests a minute";
/** The gateway cache is pruned every six hours, by the indexing process, which leaves a file to say so (gateway.ts). */
const PRUNE = { passSeconds: 7 * 3600, maxAgeSeconds: 13 * 3600 };
const CHECK_TIMEOUT_MS = 3_000;
const TOTAL_TIMEOUT_MS = 5_000;
const CACHE_MS = 15_000;

const worst = (all: Status[]): Status => (all.includes("fail") ? "fail" : all.includes("warn") ? "warn" : "pass");
const key = (name: string) => name.toLowerCase().replace(/[^a-z0-9_]/g, "_");

/**
 * Whether the request carries the token. `unset` when there is no token to compare with: the
 * endpoint is then closed, not open. Compared in constant time, on digests so the lengths never differ.
 */
export function authorised(header: string | undefined, token: string | undefined): "yes" | "no" | "unset" {
  if (!token) return "unset";
  const given = /^Bearer (.+)$/.exec(header ?? "")?.[1];
  if (!given) return "no";
  const digest = (s: string) => createHash("sha256").update(s).digest();
  return timingSafeEqual(digest(given), digest(token)) ? "yes" : "no";
}

/** Work done in the background, judged by when it last succeeded. */
function background(lastSuccessMs: number | null, now: number, limits: { passSeconds: number; maxAgeSeconds: number }, what: string): Check {
  const base = { lastSuccess: lastSuccessMs === null ? null : new Date(lastSuccessMs).toISOString(), ageSeconds: lastSuccessMs === null ? null : Math.max(0, Math.round((now - lastSuccessMs) / 1000)), maxAgeSeconds: limits.maxAgeSeconds };
  if (lastSuccessMs === null) return { status: "fail", ...base, detail: `${what} has never succeeded` };
  const age = base.ageSeconds!;
  if (age <= limits.passSeconds) return { status: "pass", ...base };
  if (age <= limits.maxAgeSeconds) return { status: "warn", ...base, detail: `${what} is later than usual` };
  return { status: "fail", ...base, detail: `${what} has not succeeded for ${Math.round(age / 60)} minutes` };
}

/** One check, timed, never throwing, never taking longer than it is given. */
async function run(check: () => Check | Promise<Check>, timed: boolean): Promise<Check> {
  const started = performance.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      Promise.resolve().then(check),
      new Promise<Check>((resolve) => { timer = setTimeout(() => resolve({ status: "fail", detail: "timed out" }), CHECK_TIMEOUT_MS); }),
    ]);
    return timed ? { ...result, ms: Math.round(performance.now() - started) } : result;
  } catch {
    // What went wrong stays in the log's business: a stack or a path is not for a response.
    return { status: "fail", ...(timed ? { ms: Math.round(performance.now() - started) } : {}), detail: "the check threw" };
  } finally {
    clearTimeout(timer);
  }
}

/** Every check, for these chains. */
export async function checkHealth(chains: ServedChain[], opts: HealthOptions): Promise<HealthBody> {
  const now = (opts.now ?? Date.now)();
  const pending: [string, Promise<Check>][] = [];
  const add = (name: string, check: () => Check | Promise<Check>, timed = false) => pending.push([key(name), run(check, timed)]);

  for (const f of opts.failed ?? []) add(`indexer_${f.slug}`, () => ({ status: "fail", detail: "the chain could not start" }));

  for (const c of chains) {
    // The chain's file answers a query. Everything a page shows is read from it.
    add(`database_${c.slug}`, () => {
      if (!c.db) return { status: "pass" }; // held in memory (no file): nothing to reach
      c.db.prepare("SELECT 1").get();
      return { status: "pass" };
    }, true);

    // The work this chain does in the background (runtime.ts JOBS), each judged by when it last
    // succeeded. Every job a chain runs is here, because this reads the same list the timers are
    // set from. What the site runs without is a warning at worst.
    const s = c.status();
    const jobs = Object.entries(s.jobs ?? {});
    // No record at all (as opposed to a chain that does no background work): the indexing process has never reported for it.
    if (s.jobs === undefined) add(`indexer_${c.slug}`, () => ({ status: "fail", lastSuccess: null, ageSeconds: null, maxAgeSeconds: POLL.maxAgeSeconds, detail: "the indexing process has not reported" }));
    for (const [name, job] of jobs) {
      if (!job) continue;
      add(`${name}_${c.slug}`, () => {
        let check = background(job.lastOkAt, now, job, job.what);
        if (check.status === "fail" && !job.critical) check = { ...check, status: "warn" };
        // Why, where it is known and short: the allowance, not an error's text.
        return name === "indexer" && check.status !== "pass" && s.state === "paused" ? { ...check, detail: "indexing is paused: the RPC request allowance is spent" } : check;
      });
    }
  }

  // enswhois, which the ENS worker asks for the name behind a v1 token (ens.ts). Judged by how its
  // last lookups went, since it is only asked when a new name turns up. Without it new ENS-bound
  // agents wait for their name and manifest; everything already read is served as it is.
  for (const c of chains) {
    const asked = c.status().enswhois;
    if (asked) add(`enswhois_${c.slug}`, () => (asked.failures >= 3 ? { status: "warn", detail: `enswhois has failed the last ${asked.failures} lookups` } : asked.keyRejected ? { status: "warn", detail: KEY_REJECTED } : { status: "pass" }));
  }

  // enswhois again, asked by the API for the names a wallet holds (ens-names.ts): the wizard's
  // list to pick from. Without it the wizard still takes a typed name.
  const owned = opts.ownedNames;
  if (owned) add("enswhois_names", () => (owned.failures >= 3 ? { status: "warn", detail: `enswhois has failed the last ${owned.failures} lookups of a wallet's names` } : owned.keyRejected ? { status: "warn", detail: KEY_REJECTED } : { status: "pass" }));

  // The thread the stats are worked out on. Without it they are still answered, by the thread
  // that answers everything else - which waits a second or two each time a chain's log changes.
  if (opts.statsThread !== undefined) add("stats_thread", () => (opts.statsThread ? { status: "pass" } : { status: "warn", detail: "the stats thread isn't up: stats are worked out by the process itself, and hold up its other answers while they are" }));

  // The tables lists are asked of. Without them a page can't be answered from the file.
  if (chains.some((c) => c.readModel)) add("tables", () => (chains.every((c) => !c.readModel || c.readModel.usable) ? { status: "pass" } : { status: "fail", detail: "the list tables are not built" }));

  // Our own API, asked the way a page asks it.
  add("api", async () => {
    const answer = await handleApi(chains, "identities?limit=1");
    const body = JSON.parse(answer.body) as { items?: unknown; total?: unknown };
    return answer.status === 200 && Array.isArray(body.items) && typeof body.total === "number" ? { status: "pass" } : { status: "fail", detail: "the identities list did not answer as a list" };
  }, true);

  // A full disk stops every write the indexer makes.
  if (opts.dataDir) add("disk", () => {
    const fs = statfsSync(opts.dataDir!);
    const used = Math.round((1 - fs.bavail / fs.blocks) * 100);
    return used >= 90 ? { status: "fail", detail: `the disk is ${used}% full` } : used >= 80 ? { status: "warn", detail: `the disk is ${used}% full` } : { status: "pass" };
  });

  // The ipfs/ar cache is kept inside its size limit by a prune every six hours. The site runs without it, until the disk fills.
  if (opts.dataDir) add("cache_prune", () => {
    const check = background(prunedAt(), now, PRUNE, "the prune of the gateway cache");
    return check.status === "fail" ? { ...check, status: "warn" } : check;
  });

  // Near its heap limit this process will be restarted, which takes seconds: worth knowing, not an outage.
  add("memory", () => {
    const heap = getHeapStatistics();
    const used = Math.round((heap.used_heap_size / heap.heap_size_limit) * 100);
    return used >= 85 ? { status: "warn", detail: `the heap is at ${used}% of its limit` } : { status: "pass" };
  });

  let overall: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<"late">((resolve) => { overall = setTimeout(() => resolve("late"), TOTAL_TIMEOUT_MS); });
  const checks: Record<string, Check> = {};
  await Promise.all(pending.map(async ([name, p]) => {
    const result = await Promise.race([p, late]);
    checks[name] = result === "late" ? { status: "fail", detail: "timed out" } : result;
  }));
  clearTimeout(overall);
  const failing = Object.entries(checks).filter(([, c]) => c.status === "fail").map(([name]) => name).sort();
  return { status: worst(Object.values(checks).map((c) => c.status)), failing: failing.length ? failing.join(", ") : "none", service: opts.service, version: opts.version, time: new Date(now).toISOString(), checks };
}

/** The last answer for each set of chains, kept 15 seconds: a monitor polling can't load the system. */
const kept = new Map<string, { at: number; body: HealthBody }>();

/** The response for a request: its code and its body. An empty body where the token is wrong or there is none to check against. */
export async function healthResponse(chains: ServedChain[], authorization: string | undefined, opts: HealthOptions & { token: string | undefined }): Promise<{ code: number; body: string }> {
  const who = authorised(authorization, opts.token);
  if (who === "unset") return { code: 503, body: "" };
  if (who === "no") return { code: 401, body: "" };
  const now = (opts.now ?? Date.now)();
  const scope = chains.map((c) => c.slug).join(",");
  let hit = kept.get(scope);
  if (!hit || now - hit.at >= CACHE_MS) {
    hit = { at: now, body: await checkHealth(chains, opts) };
    kept.set(scope, hit);
  }
  return { code: hit.body.status === "fail" ? 503 : 200, body: JSON.stringify(hit.body) };
}

/** Tests ask twice in a moment and expect two answers. */
export function forgetHealth(): void {
  kept.clear();
}
