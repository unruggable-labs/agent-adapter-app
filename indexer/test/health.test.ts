import { DatabaseSync } from "node:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { EventLog } from "../src/eventlog.js";
import { createServer as _unused } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import type { Address, PublicClient } from "viem";
import { authorised, checkHealth, forgetHealth, healthResponse } from "../src/health.js";
import { ProjectionStore } from "../src/projection.js";
import { ChainRuntime, JOBS, type ChainStatus, type JobHealth, type JobName } from "../src/runtime.js";
import { startServer, type ServedChain } from "../src/server.js";
import { ViewCache } from "../src/views.js";

void _unused;
const ADAPTER = "0x9fe46736679d2d9a65f0992f2272de9f3c7fa6e0" as Address;
const TOKEN = "a-token-for-the-test";
const NOW = Date.parse("2026-12-21T19:00:00Z");
const opts = { service: "adapterscan", version: "abc1234", now: () => NOW, token: TOKEN };
const bearer = `Bearer ${TOKEN}`;

const job = (name: JobName, secondsAgo: number | null): [JobName, JobHealth] => [name, { lastOkAt: secondsAgo === null ? null : NOW - secondsAgo * 1000, ...JOBS[name] }];
/** The work a chain on the box does, all of it on time. */
const onTime = (): Partial<Record<JobName, JobHealth>> => Object.fromEntries([job("indexer", 30), job("tables", 1), job("status", 2), job("watcher", 120), job("worker", 1), job("tokens", 20), job("requests", 1), job("table_check", 40)]);

/** A chain as the server sees one, with the status we say it has. */
function chain(slug: string, status: Partial<ChainStatus> = {}, extra: Partial<ServedChain> = {}): ServedChain {
  const store = new ProjectionStore(1n, ADAPTER);
  const views = new ViewCache(store, {} as PublicClient);
  const s: ChainStatus = { state: "live", syncedTo: "100", head: "100", lastSyncAt: NOW - 30_000, error: null, jobs: onTime(), ...status };
  return { slug, label: slug, chainId: 1n, adapter: ADAPTER, store, views, timeOf: () => null, status: () => s, problems: () => [], db: new DatabaseSync(":memory:"), ...extra };
}
/** The same, with one job's last success moved. */
const with_ = (name: JobName, secondsAgo: number | null, status: Partial<ChainStatus> = {}) => chain("mainnet", { ...status, jobs: { ...onTime(), ...Object.fromEntries([job(name, secondsAgo)]) } });

describe("the health endpoint", () => {
  beforeEach(() => forgetHealth());

  it("wants the token: 401 and nothing without it or with another, and 503 when there is none to check against", async () => {
    const chains = [chain("mainnet")];
    for (const header of [undefined, "", "Bearer", "Bearer wrong", `Basic ${TOKEN}`, TOKEN, `bearer ${TOKEN}x`]) {
      expect(await healthResponse(chains, header, opts), String(header)).toEqual({ code: 401, body: "" });
    }
    expect(await healthResponse(chains, bearer, { ...opts, token: undefined })).toEqual({ code: 503, body: "" });
    expect(await healthResponse(chains, bearer, { ...opts, token: "" })).toEqual({ code: 503, body: "" });
    expect(authorised(bearer, TOKEN)).toBe("yes");
    expect(authorised(`Bearer ${TOKEN} `, TOKEN)).toBe("no");
  });

  it("passes when everything it needs is working, and says what it checked", async () => {
    const { code, body } = await healthResponse([chain("mainnet"), chain("base")], bearer, opts);
    expect(code).toBe(200);
    const b = JSON.parse(body);
    expect(b).toMatchObject({ status: "pass", service: "adapterscan", version: "abc1234", time: "2026-12-21T19:00:00.000Z" });
    expect(b.failing).toBe("none");
    const jobs = ["indexer", "requests", "status", "table_check", "tables", "tokens", "watcher", "worker"];
    expect(Object.keys(b.checks).sort()).toEqual(["api", "database_base", "database_mainnet", "memory", ...jobs.flatMap((j) => [`${j}_base`, `${j}_mainnet`])].sort());
    for (const [name, check] of Object.entries(b.checks) as [string, { status: string }][]) expect(check.status, name).toBe("pass");
    expect(b.checks.indexer_mainnet).toEqual({ status: "pass", lastSuccess: "2026-12-21T18:59:30.000Z", ageSeconds: 30, maxAgeSeconds: 300 });
    expect(typeof b.checks.database_mainnet.ms).toBe("number");
    expect(typeof b.checks.api.ms).toBe("number");
    // Keys a monitor can address: lower case, digits, underscores.
    for (const name of Object.keys(b.checks)) expect(name).toMatch(/^[a-z0-9_]+$/);
  });

  it("fails, with 503, when one thing it needs isn't working - and still reports the rest", async () => {
    const broken = new DatabaseSync(":memory:");
    broken.close();
    const { code, body } = await healthResponse([chain("mainnet"), chain("base", {}, { db: broken })], bearer, opts);
    expect(code).toBe(503);
    const b = JSON.parse(body);
    expect(b.status).toBe("fail");
    expect(b.failing).toBe("database_base");
    expect(b.checks.database_base).toMatchObject({ status: "fail", detail: "the check threw" });
    expect(b.checks.database_mainnet.status).toBe("pass");
    expect(b.checks.indexer_base.status).toBe("pass");
    // Nothing of the error itself: no message, no path, no stack.
    expect(body).not.toMatch(/Error|\.ts|at /);
  });

  it("judges background work by when it last succeeded: late is a warning, too late or never is a failure", async () => {
    const indexer = async (c: ServedChain) => (await checkHealth([c], opts)).checks.indexer_mainnet;
    expect((await indexer(with_("indexer", 150))).status).toBe("pass");
    expect(await indexer(with_("indexer", 200))).toEqual({ status: "warn", lastSuccess: "2026-12-21T18:56:40.000Z", ageSeconds: 200, maxAgeSeconds: 300, detail: "the poll for new events is later than usual" });
    expect(await indexer(with_("indexer", 2400))).toEqual({ status: "fail", lastSuccess: "2026-12-21T18:20:00.000Z", ageSeconds: 2400, maxAgeSeconds: 300, detail: "the poll for new events has not succeeded for 40 minutes" });
    expect(await indexer(with_("indexer", null))).toMatchObject({ status: "fail", lastSuccess: null, ageSeconds: null, detail: "the poll for new events has never succeeded" });
    // A stale indexer is the whole answer's failure, a 503, and named.
    forgetHealth();
    const stale = await healthResponse([with_("indexer", 2400)], bearer, opts);
    expect(stale.code).toBe(503);
    expect(JSON.parse(stale.body)).toMatchObject({ status: "fail", failing: "indexer_mainnet" });
    // Two things failing are both named, in order, comma separated.
    forgetHealth();
    const two = await healthResponse([chain("mainnet", { jobs: { ...onTime(), ...Object.fromEntries([job("indexer", 2400), job("tables", 900)]) } })], bearer, opts);
    expect(JSON.parse(two.body).failing).toBe("indexer_mainnet, tables_mainnet");
    // Paused because the request allowance ran out: said in those words.
    expect((await indexer(with_("indexer", 2400, { state: "paused" }))).detail).toBe("indexing is paused: the RPC request allowance is spent");
    // A chain that could not start at all, and one the indexing process has never reported for.
    expect((await checkHealth([chain("mainnet")], { ...opts, failed: [{ slug: "base", error: "database is locked at /srv/secret/path" }] })).checks.indexer_base).toEqual({ status: "fail", detail: "the chain could not start" });
    expect((await checkHealth([chain("mainnet", { jobs: undefined })], opts)).checks.indexer_mainnet).toMatchObject({ status: "fail", detail: "the indexing process has not reported" });
  });

  it("only warns about what the site can run without: a watcher, a token lister, a worker that has stopped", async () => {
    for (const name of ["watcher", "tokens", "worker", "requests", "table_check"] as const) {
      const b = await checkHealth([with_(name, 3 * 3600)], opts);
      expect(b.checks[`${name}_mainnet`], name).toMatchObject({ status: "warn", ageSeconds: 10800 });
      expect(b.status, name).toBe("warn");
      expect(b.failing, name).toBe("none");
    }
    forgetHealth();
    expect((await healthResponse([with_("watcher", 3 * 3600)], bearer, opts)).code).toBe(200);
    // And fails for what it can't: the rows the API reads no longer being written, the indexer no longer saying how it is.
    for (const name of ["tables", "status"] as const) expect((await checkHealth([with_(name, 3600)], opts)).failing, name).toBe(`${name}_mainnet`);
  });

  it("keeps its answer for fifteen seconds, so polling it is not work", async () => {
    let asked = 0;
    const c = chain("mainnet");
    const counted: ServedChain = { ...c, status: () => (asked++, c.status()) };
    let now = NOW;
    const o = { ...opts, now: () => now };
    await healthResponse([counted], bearer, o);
    const first = asked;
    await healthResponse([counted], bearer, o);
    now += 14_000;
    await healthResponse([counted], bearer, o);
    expect(asked).toBe(first);
    now += 2_000;
    await healthResponse([counted], bearer, o);
    expect(asked).toBeGreaterThan(first);
  });
});

describe("the health endpoint, over HTTP", () => {
  const servers: { close: () => void }[] = [];
  afterAll(() => { servers.forEach((s) => s.close()); delete process.env.HEALTH_TOKEN; });

  it("answers the monitor with the token and nobody without, and says no-store", async () => {
    process.env.HEALTH_TOKEN = TOKEN;
    forgetHealth();
    const store = new ProjectionStore(1n, ADAPTER);
    const runtime = new ChainRuntime({ slug: "mainnet", label: "Ethereum", store, client: {} as PublicClient, adapter: ADAPTER });
    const server = startServer([runtime], 0);
    servers.push(server);
    await new Promise((r) => server.once("listening", r));
    const at = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const none = await fetch(`${at}/api/health`);
    expect(none.status).toBe(401);
    expect(await none.text()).toBe("");
    expect((await fetch(`${at}/api/health`, { headers: { authorization: "Bearer nope" } })).status).toBe(401);
    const ok = await fetch(`${at}/api/health`, { headers: { authorization: bearer } });
    expect(ok.headers.get("cache-control")).toBe("no-store");
    expect(ok.headers.get("content-type")).toBe("application/json");
    const b = await ok.json();
    expect(b.service).toBe("adapterscan");
    expect(b.checks.api.status).toBe("pass");
    // The deploy's own check stays open, and says only yes or no to anyone but the box.
    expect((await fetch(`${at}/api/ready`)).status).toBe(200);
    delete process.env.HEALTH_TOKEN;
    expect((await fetch(`${at}/api/health`, { headers: { authorization: bearer } })).status).toBe(503);
  });
});

describe("no background work goes unwatched", () => {
  it("makes a check of every job a chain can run", async () => {
    const every = Object.fromEntries((Object.keys(JOBS) as JobName[]).map((name) => job(name, 1)));
    const b = await checkHealth([chain("mainnet", { jobs: every })], opts);
    for (const name of Object.keys(JOBS)) expect(b.checks[`${name}_mainnet`], name).toBeDefined();
  });

  it("a running chain puts each of its jobs on record, and each has its check", async () => {
    const log = new EventLog(":memory:", { chainId: 1n, adapter: ADAPTER, fromBlock: 1n });
    const store = new ProjectionStore(1n, ADAPTER);
    const ingester = { next: 1n, replay: () => 0, sync: async () => 0 };
    const runtime = new ChainRuntime({ slug: "mainnet", label: "Ethereum", store, client: {} as PublicClient, adapter: ADAPTER, ingester: ingester as never, log, enrichmentMode: "events", timestampBackfill: true });
    const jobs = Object.keys(runtime.status().jobs ?? {}).sort();
    // In memory there is no status file or request queue; on the box there are those two as well.
    // Ethereum is the chain with ENS names, so it has the job that reads them (ens.ts) as well.
    expect(jobs).toEqual(["ens", "indexer", "table_check", "tables", "timestamps", "tokens", "watcher", "worker"]);
    const b = await checkHealth([runtime], opts);
    for (const name of jobs) expect(b.checks[`${name}_mainnet`], name).toBeDefined();
    // And the service that job asks, judged by how its last lookups went.
    expect(b.checks.enswhois_mainnet).toEqual({ status: "pass" });
    const failing = { ...runtime, status: () => ({ ...runtime.status(), enswhois: { lastOkAt: null, failures: 3, error: "enswhois answered 503" } }), problems: () => [] };
    expect((await checkHealth([failing as never], opts)).checks.enswhois_mainnet).toMatchObject({ status: "warn" });
    // And enswhois as the API asks it, for a wallet's names: there only on the site that does.
    expect(b.checks.enswhois_names).toBeUndefined();
    // The stats thread, where the process has one: up is a pass, down a warning and never worse (the process answers the stats itself).
    expect(b.checks.stats_thread).toBeUndefined();
    expect((await checkHealth([runtime], { ...opts, statsThread: true })).checks.stats_thread).toEqual({ status: "pass" });
    const down = await checkHealth([runtime], { ...opts, statsThread: false });
    expect(down.checks.stats_thread).toMatchObject({ status: "warn" });
    // It changes nothing else about the answer: the same checks, each with the status it had
    // (their details carry ages and timings, which two answers needn't share).
    const statuses = (checks: Record<string, { status: string }>) => Object.fromEntries(Object.entries(checks).filter(([name]) => name !== "stats_thread").map(([name, c]) => [name, c.status]));
    expect(statuses(down.checks)).toEqual(statuses(b.checks));
    const asked = await checkHealth([runtime], { ...opts, ownedNames: { lastOkAt: null, failures: 0, error: null } });
    expect(asked.checks.enswhois_names).toEqual({ status: "pass" });
    expect((await checkHealth([runtime], { ...opts, ownedNames: { lastOkAt: null, failures: 3, error: "enswhois answered 429" } })).checks.enswhois_names).toMatchObject({ status: "warn" });
    // A key enswhois rejects is a warning on both: the asking goes on without it.
    const rejected = { ...runtime, status: () => ({ ...runtime.status(), enswhois: { lastOkAt: 1, failures: 0, error: null, keyRejected: true } }), problems: () => [] };
    expect((await checkHealth([rejected as never], { ...opts, ownedNames: { lastOkAt: 1, failures: 0, error: null, keyRejected: true } })).checks).toMatchObject({ enswhois_mainnet: { status: "warn" }, enswhois_names: { status: "warn" } });
    // None has run: each is "never", a failure for what the site needs and a warning for the rest.
    expect(b.checks.indexer_mainnet.status).toBe("fail");
    expect(b.checks.watcher_mainnet.status).toBe("warn");
    log.close();
  });

  it("every timer in the indexer is one the health endpoint knows about", () => {
    // A timer is background work. Each file that sets one is listed here with the check that
    // watches it; a new setInterval anywhere else fails this until it has a check and a line here.
    const watched: Record<string, { timers: number; check: string }> = {
      "runtime.ts": { timers: 1, check: "every job in JOBS, through `every`" },
      "views.ts": { timers: 1, check: "worker_<chain>" },
      "gateway.ts": { timers: 1, check: "cache_prune" },
    };
    const dir = fileURLToPath(new URL("../src/", import.meta.url));
    for (const file of readdirSync(dir).filter((f) => f.endsWith(".ts"))) {
      const timers = (readFileSync(join(dir, file), "utf8").match(/\bsetInterval\(/g) ?? []).length;
      expect(timers, `${file} sets ${timers} timer(s): background work needs a health check (health.ts) and a line in this test`).toBe(watched[file]?.timers ?? 0);
    }
    // And the runtime's one timer is the helper that insists on a name from JOBS.
    expect(readFileSync(join(dir, "runtime.ts"), "utf8")).toMatch(/private every\(name: JobName/);
  });
});
