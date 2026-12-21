import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { isPublicAddress, safeFetch, setSafeFetchTransport, type Transport } from "../src/safefetch.js";

const opts = { timeoutMs: 2000, maxBytes: 1000 };

describe("fetching a stranger's URL", () => {
  it("knows the public internet from this machine, private networks and the cloud's metadata address", () => {
    for (const a of ["93.184.216.34", "8.8.8.8", "2606:4700:4700::1111"]) expect(isPublicAddress(a), a).toBe(true);
    for (const a of [
      "127.0.0.1", "127.9.9.9", "0.0.0.0", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.1.1", "169.254.169.254", "100.64.0.1",
      "::1", "::", "fe80::1", "fc00::1", "fd12:3456::1", "::ffff:127.0.0.1", "::ffff:7f00:1", "::ffff:10.0.0.1", "64:ff9b::7f00:1", "not an address",
    ]) expect(isPublicAddress(a), a).toBe(false);
  });

  describe("over the real transport", () => {
    let server: Server;
    let port = 0;
    let hits = 0;
    beforeAll(async () => {
      setSafeFetchTransport(null);
      server = createServer((_req, res) => { hits++; res.end(JSON.stringify({ name: "the secret on localhost" })); });
      await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
      port = (server.address() as AddressInfo).port;
    });
    afterAll(() => server.close());

    it("never asks this machine, by address, by name, or written as IPv6", async () => {
      for (const url of [`http://127.0.0.1:${port}/`, `http://localhost:${port}/`, `http://[::ffff:127.0.0.1]:${port}/`, `http://[::1]:${port}/`, "http://169.254.169.254/latest/meta-data/"]) {
        expect(await safeFetch(url, opts), url).toBeNull();
      }
      expect(hits).toBe(0);
    });

    it("answers null for what isn't http, and for credentials in the URL", async () => {
      for (const url of ["file:///etc/passwd", "ftp://example.com/x", "gopher://example.com/", "not a url", "https://user:pass@example.com/"]) expect(await safeFetch(url, opts), url).toBeNull();
    });
  });

  describe("with each hop checked", () => {
    const pages: Record<string, () => Response> = {};
    const asked: string[] = [];
    const via: Transport = async (url) => (asked.push(url.href), pages[url.href]?.() ?? new Response(null, { status: 404 }));

    it("follows a redirect by hand, so one to a private address is a new URL to refuse, not a hop inside fetch", async () => {
      pages["https://a.example/doc"] = () => new Response(null, { status: 302, headers: { location: "https://b.example/final" } });
      pages["https://b.example/final"] = () => new Response("hello", { headers: { "content-type": "text/plain" } });
      expect(await safeFetch("https://a.example/doc", opts, via)).toEqual({ body: Buffer.from("hello"), type: "text/plain" });
      expect(asked).toEqual(["https://a.example/doc", "https://b.example/final"]);

      // A redirect to another scheme stops there.
      pages["https://a.example/file"] = () => new Response(null, { status: 302, headers: { location: "file:///etc/passwd" } });
      expect(await safeFetch("https://a.example/file", opts, via)).toBeNull();
      // And a loop ends after five.
      pages["https://a.example/loop"] = () => new Response(null, { status: 302, headers: { location: "https://a.example/loop" } });
      asked.length = 0;
      expect(await safeFetch("https://a.example/loop", opts, via)).toBeNull();
      expect(asked.length).toBe(6);
    });

    it("reads no more than the limit, whatever the length it was told", async () => {
      pages["https://a.example/big"] = () => new Response("x".repeat(5000)); // no content-length worth trusting
      expect(await safeFetch("https://a.example/big", opts, via)).toBeNull();
      pages["https://a.example/declared"] = () => new Response("x", { headers: { "content-length": "999999" } });
      expect(await safeFetch("https://a.example/declared", opts, via)).toBeNull();
      pages["https://a.example/fits"] = () => new Response("x".repeat(1000));
      expect((await safeFetch("https://a.example/fits", opts, via))?.body.length).toBe(1000);
      pages["https://a.example/gone"] = () => new Response("no", { status: 500 });
      expect(await safeFetch("https://a.example/gone", opts, via)).toBeNull();
    });
  });
});
