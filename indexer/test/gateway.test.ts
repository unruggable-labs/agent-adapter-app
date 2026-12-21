import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { configureGatewayCache, fetchContent, parseContentUri, proxyPath, resetGatewayCooldowns, resetGatewayState, setGatewayFetch } from "../src/gateway.js";

const png = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
const reply = (status: number, body: Buffer = Buffer.alloc(0), type = "image/png") =>
  new Response(status === 204 ? null : new Uint8Array(body), { status, headers: { "content-type": type } });

describe("content gateway", () => {
  let dir: string;
  let calls: string[];
  beforeEach(() => {
    resetGatewayState();
    dir = mkdtempSync(join(tmpdir(), "gw-"));
    configureGatewayCache(dir);
    calls = [];
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("promotes an already queued visible image ahead of background metadata without duplicating its fetch", async () => {
    const order: string[] = [];
    const release: (() => void)[] = [];
    setGatewayFetch(async (input) => {
      const path = String(input).split("/").at(-1)!;
      order.push(path);
      if (path.startsWith("busy")) await new Promise<void>((resolve) => release.push(resolve));
      return reply(200, png);
    });
    const busy = Array.from({ length: 6 }, (_, i) => fetchContent("ar", `busy${i}`));
    for (let attempt = 0; attempt < 100 && release.length < 6; attempt++) await new Promise((resolve) => setTimeout(resolve, 1));
    expect(release).toHaveLength(6);
    const background = fetchContent("ar", "background");
    const image = fetchContent("ar", "visible");
    // Let disk cache checks enqueue both requests before promoting the existing one.
    await new Promise((resolve) => setTimeout(resolve, 20));
    const promoted = fetchContent("ar", "visible", true);
    await new Promise((resolve) => setTimeout(resolve, 20));
    release.forEach((resolve) => resolve());
    await Promise.all([...busy, background, image, promoted]);
    expect(order.slice(6)).toEqual(["visible", "background"]);
    expect(order.filter((path) => path === "visible")).toHaveLength(1);
  });

  it("reads every spelling of a content address, and nothing else", () => {
    expect(parseContentUri("ipfs://bafyfoo/7.png")).toEqual({ scheme: "ipfs", path: "bafyfoo/7.png" });
    expect(parseContentUri("ipfs://ipfs/bafyfoo")).toEqual({ scheme: "ipfs", path: "bafyfoo" });
    expect(parseContentUri("https://ipfs.io/ipfs/bafyfoo/a.png?x=1")).toEqual({ scheme: "ipfs", path: "bafyfoo/a.png" });
    expect(parseContentUri("https://bafybeievztwgzp6zi3hbdkm4yql5ufxrkj6adxyr3ssk6em4437qzpfghe.ipfs.dweb.link/img.png")).toEqual({ scheme: "ipfs", path: "bafybeievztwgzp6zi3hbdkm4yql5ufxrkj6adxyr3ssk6em4437qzpfghe/img.png" });
    expect(parseContentUri("ar://abc_DEF-123")).toEqual({ scheme: "ar", path: "abc_DEF-123" });
    expect(parseContentUri("https://arweave.net/r7YgEsEQqIcwiihV1O2f1uWdC4X3oWmgzysp8uQS_Ew/667.json")).toEqual({ scheme: "ar", path: "r7YgEsEQqIcwiihV1O2f1uWdC4X3oWmgzysp8uQS_Ew/667.json" });
    expect(parseContentUri("https://ardrive.net/_FbjQgvq0n9m6rCLOqoi9r7gVKgiejZ3QakE20ScAOQ")).toEqual({ scheme: "ar", path: "_FbjQgvq0n9m6rCLOqoi9r7gVKgiejZ3QakE20ScAOQ" });
    expect(parseContentUri("https://arweave.net/graphql")).toBeNull(); // not a transaction id
    expect(parseContentUri("ipfs://bafy/../etc")).toBeNull();
    expect(parseContentUri("https://cdn.example/x.png")).toBeNull();
    expect(proxyPath("ipfs://bafyfoo/7.png")).toBe("/ipfs/bafyfoo/7.png");
    expect(proxyPath("https://cdn.example/x.png")).toBeNull();
  });

  it("moves on from a gateway that rate-limits, rests it, and caches what it got on disk", async () => {
    setGatewayFetch(async (input) => {
      const url = String(input);
      calls.push(url);
      if (url.startsWith("https://ipfs.filebase.io/")) return reply(429, Buffer.from("slow down"), "text/plain");
      return reply(200, png);
    });
    const first = await fetchContent("ipfs", "bafyone/a.png");
    expect(first).toEqual({ body: png, type: "image/png" });
    expect(calls).toEqual(["https://ipfs.filebase.io/ipfs/bafyone/a.png", "https://gateway.pinata.cloud/ipfs/bafyone/a.png"]);

    // the same address again: from disk, no network
    calls.length = 0;
    expect(await fetchContent("ipfs", "bafyone/a.png")).toEqual(first);
    expect(calls).toEqual([]);

    // a different address: the rate-limited gateway is resting, so the next one is asked first
    await fetchContent("ipfs", "bafytwo/b.png");
    expect(calls).toEqual(["https://gateway.pinata.cloud/ipfs/bafytwo/b.png"]);
  });

  it("gives up when no gateway has it, and does not ask again for a while", async () => {
    setGatewayFetch(async (input) => {
      calls.push(String(input));
      return reply(404, Buffer.from("nope"), "text/plain");
    });
    expect(await fetchContent("ipfs", "bafymissing")).toBeNull();
    const asked = calls.length;
    expect(asked).toBeGreaterThan(1); // every gateway was tried
    expect(await fetchContent("ipfs", "bafymissing")).toBeNull();
    expect(calls.length).toBe(asked); // remembered as a miss
  });

  it("doesn't remember a miss it never asked about: every gateway was resting or failing", async () => {
    let limited = true;
    setGatewayFetch(async (input) => {
      calls.push(String(input));
      return limited ? reply(429, Buffer.from("slow down"), "text/plain") : reply(200, png);
    });
    expect(await fetchContent("ar", "busy")).toBeNull();
    expect(calls).toEqual(["https://arweave.net/busy", "https://ardrive.net/busy"]);
    // Once the gateways are back, the same path is asked again rather than held as a miss.
    limited = false;
    resetGatewayCooldowns();
    expect(await fetchContent("ar", "busy")).toEqual({ body: png, type: "image/png" });
  });

  it("asks a project's own gateway first for the content it named, and not for anything else", async () => {
    setGatewayFetch(async (input) => {
      calls.push(String(input));
      return String(input).startsWith("https://punks.example/") ? reply(200, png) : reply(504, Buffer.from("timeout"), "text/plain");
    });
    expect(parseContentUri("https://punks.example/ipfs/bafyhive/161.webp")).toEqual({ scheme: "ipfs", path: "bafyhive/161.webp" });
    expect(await fetchContent("ipfs", "bafyhive/161.webp")).toEqual({ body: png, type: "image/png" });
    expect(calls).toEqual(["https://punks.example/ipfs/bafyhive/161.webp"]);
    // A public gateway in a URI is just a spelling: nothing is remembered for it.
    parseContentUri("https://dweb.link/ipfs/bafyother/1.png");
    calls.length = 0;
    await fetchContent("ipfs", "bafyother/1.png");
    expect(calls[0]).toBe("https://ipfs.filebase.io/ipfs/bafyother/1.png");
  });

  it("dedupes concurrent requests for one address", async () => {
    setGatewayFetch(async (input) => {
      calls.push(String(input));
      await new Promise((r) => setTimeout(r, 10));
      return reply(200, png);
    });
    const [a, b, c] = await Promise.all([fetchContent("ar", "txid"), fetchContent("ar", "txid"), fetchContent("ar", "txid")]);
    expect(a).toEqual(b);
    expect(b).toEqual(c);
    expect(calls).toEqual(["https://arweave.net/txid"]);
  });
  it("keeps the cache inside its size limit, oldest documents first, a document and its type together", async () => {
    const { mkdtempSync, writeFileSync, utimesSync, readdirSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { pruneCache } = await import("../src/gateway.js");
    const at = mkdtempSync(join(tmpdir(), "gateway-prune-"));
    const now = Date.now();
    const put = (name: string, bytes: number, daysOld: number) => {
      for (const [file, size] of [[name, bytes], [`${name}.json`, 10]] as const) {
        writeFileSync(join(at, file), Buffer.alloc(size));
        utimesSync(join(at, file), new Date(now - daysOld * 86_400_000), new Date(now - daysOld * 86_400_000));
      }
    };
    put("a", 400, 5);
    put("b", 400, 4);
    put("c", 400, 3);
    put("ancient", 50, 90);
    writeFileSync(join(at, "sources.json"), "{}");
    // Under the limit: only what is past its age goes.
    expect(await pruneCache(at, 5000, now)).toEqual({ files: 1, bytes: 60 });
    expect(readdirSync(at).sort()).toEqual(["a", "a.json", "b", "b.json", "c", "c.json", "sources.json"]);
    // Over it: the oldest go until it is under nine tenths.
    expect((await pruneCache(at, 1000, now)).files).toBe(1);
    expect(readdirSync(at).sort()).toEqual(["b", "b.json", "c", "c.json", "sources.json"]);
    expect((await pruneCache(at, 1000, now)).files).toBe(0);
  });

  it("the public route's fetch keeps only what its caller says is worth keeping", async () => {
    let asked = 0;
    setGatewayFetch(async () => (asked++, new Response("{}", { headers: { "content-type": "application/json" } })));
    const picturesOnly = (c: { type: string }) => /^image\//.test(c.type);
    expect((await fetchContent("ipfs", "bafynotapicture/doc.json", true, picturesOnly))?.type).toBe("application/json");
    await fetchContent("ipfs", "bafynotapicture/doc.json", true, picturesOnly);
    expect(asked).toBe(2); // not kept, so asked again
    await fetchContent("ipfs", "bafykept/doc.json");
    await fetchContent("ipfs", "bafykept/doc.json");
    expect(asked).toBe(3); // kept
  });
});
