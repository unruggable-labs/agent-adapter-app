import { DatabaseSync } from "node:sqlite";
import { createServer as _unused } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import type { Address, PublicClient } from "viem";
import { authorised, checkHealth, forgetHealth, healthResponse } from "../src/health.js";
import { ProjectionStore } from "../src/projection.js";
import type { ChainStatus } from "../src/runtime.js";
import { ChainRuntime } from "../src/runtime.js";
import { startServer, type ServedChain } from "../src/server.js";
import { ViewCache } from "../src/views.js";

void _unused;
const ADAPTER = "0x9fe46736679d2d9a65f0992f2272de9f3c7fa6e0" as Address;
const TOKEN = "a-token-for-the-test";
const NOW = Date.parse("2026-12-21T19:00:00Z");
const opts = { service: "adapterscan", version: "abc1234", now: () => NOW, token: TOKEN };
const bearer = `Bearer ${TOKEN}`;

/** A chain as the server sees one, with the status we say it has. */
function chain(slug: string, status: Partial<ChainStatus> = {}, extra: Partial<ServedChain> = {}): ServedChain {
  const store = new ProjectionStore(1n, ADAPTER);
  const views = new ViewCache(store, {} as PublicClient);
  const s: ChainStatus = { state: "live", syncedTo: "100", head: "100", lastSyncAt: NOW - 30_000, error: null, watcher: { lastOkAt: NOW - 120_000, failures: 0, error: null }, ...status };
  return { slug, label: slug, chainId: 1n, adapter: ADAPTER, store, views, timeOf: () => null, status: () => s, problems: () => [], db: new DatabaseSync(":memory:"), ...extra };
}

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
    expect(Object.keys(b.checks).sort()).toEqual(["api", "database_base", "database_mainnet", "indexer_base", "indexer_mainnet", "memory", "watcher_base", "watcher_mainnet"]);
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
    expect(b.checks.database_base).toMatchObject({ status: "fail", detail: "the check threw" });
    expect(b.checks.database_mainnet.status).toBe("pass");
    expect(b.checks.indexer_base.status).toBe("pass");
    // Nothing of the error itself: no message, no path, no stack.
    expect(body).not.toMatch(/Error|\.ts|at /);
  });

  it("judges the indexer by when it last succeeded: late is a warning, too late or never is a failure", async () => {
    const at = (secondsAgo: number | null) => chain("mainnet", { lastSyncAt: secondsAgo === null ? null : NOW - secondsAgo * 1000 });
    const indexer = async (c: ServedChain) => (await checkHealth([c], opts)).checks.indexer_mainnet;
    expect((await indexer(at(150))).status).toBe("pass");
    expect(await indexer(at(200))).toEqual({ status: "warn", lastSuccess: "2026-12-21T18:56:40.000Z", ageSeconds: 200, maxAgeSeconds: 300, detail: "the poll for new events is later than usual" });
    expect(await indexer(at(2400))).toEqual({ status: "fail", lastSuccess: "2026-12-21T18:20:00.000Z", ageSeconds: 2400, maxAgeSeconds: 300, detail: "the poll for new events has not succeeded for 40 minutes" });
    expect(await indexer(at(null))).toMatchObject({ status: "fail", lastSuccess: null, ageSeconds: null, detail: "the poll for new events has never succeeded" });
    // A stale indexer is the whole answer's failure, and a 503.
    forgetHealth();
    expect((await healthResponse([at(2400)], bearer, opts)).code).toBe(503);
    // Just started and still on its first sync: a warning, and 200 - a deploy is not an alert.
    const starting = chain("mainnet", { lastSyncAt: null, state: "syncing" });
    expect(await indexer(starting)).toMatchObject({ status: "warn", detail: "starting: the first sync has not finished" });
    forgetHealth();
    expect((await healthResponse([starting], bearer, opts)).code).toBe(200);
    // Paused because the request allowance ran out: said in those words.
    expect((await indexer(chain("mainnet", { lastSyncAt: NOW - 2400_000, state: "paused" }))).detail).toBe("indexing is paused: the RPC request allowance is spent");
    // A chain that could not start at all.
    expect((await checkHealth([chain("mainnet")], { ...opts, failed: [{ slug: "base", error: "database is locked at /srv/secret/path" }] })).checks.indexer_base).toEqual({ status: "fail", detail: "the chain could not start" });
  });

  it("only warns about what the site can run without: a watcher that has stopped", async () => {
    const stale = chain("mainnet", { watcher: { lastOkAt: NOW - 3 * 3600_000, failures: 30, error: "boom at /some/path" } });
    const b = await checkHealth([stale], opts);
    expect(b.checks.watcher_mainnet).toMatchObject({ status: "warn", ageSeconds: 10800, maxAgeSeconds: 900 });
    expect(b.status).toBe("warn");
    expect(JSON.stringify(b)).not.toContain("boom");
    forgetHealth();
    expect((await healthResponse([stale], bearer, opts)).code).toBe(200);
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
