import { lookup as dnsLookup } from "node:dns";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { BlockList, isIP, type LookupFunction } from "node:net";
import { Readable } from "node:stream";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";

/**
 * Fetching a URL somebody else wrote. A token's metadata URI, an agent's registration file, a
 * picture: each is an address a stranger put on a chain, and the worker goes and gets it. Left
 * alone that is a way to make this box ask its own neighbours - a database on localhost, the
 * cloud's metadata service, another site's admin port - and publish what they answer as a "name"
 * or a "description". So every such fetch comes through here:
 *
 *   - http and https only, no credentials in the URL;
 *   - the host must resolve to public addresses only, and the connection is made to the address
 *     that was checked (the check is the socket's own lookup, so a DNS answer that changes between
 *     "check" and "connect" changes nothing);
 *   - redirects are followed by hand, each hop checked the same way, five at most;
 *   - the body is read up to a limit and dropped past it, whatever content-length said.
 *
 * Content-addressed documents (ipfs, ar) don't come through here: they go to the gateways we
 * chose (gateway.ts), not to an address a stranger chose.
 */

const MAX_REDIRECTS = 5;

/** Everything that isn't the public internet: this machine, private networks, link-local (cloud metadata), reserved. */
const blocked = new BlockList();
for (const [net, bits] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24],
  ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const) blocked.addSubnet(net, bits, "ipv4");
for (const [net, bits] of [
  ["::", 127], // :: and ::1
  ["64:ff9b::", 96], ["100::", 64], ["2001:db8::", 32], ["fc00::", 7], ["fe80::", 10], ["ff00::", 8],
] as const) blocked.addSubnet(net, bits, "ipv6");

/** Whether an IP address is one on the public internet. An IPv4 address written as IPv6 is judged as the IPv4 it is. */
export function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return !blocked.check(address, "ipv4");
  if (family !== 6) return false;
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address) ?? /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(address);
  if (mapped) {
    if (mapped[2] === undefined) return isPublicAddress(mapped[1]);
    const hi = parseInt(mapped[1], 16), lo = parseInt(mapped[2], 16);
    return isPublicAddress(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
  }
  return !blocked.check(address, "ipv6");
}

class NotPublic extends Error {
  constructor(host: string) {
    super(`${host} is not a public address`);
  }
}

/** The socket's own name lookup, refusing a name any of whose addresses isn't public. */
const publicLookup: LookupFunction = (hostname, options, callback) => {
  dnsLookup(hostname, { ...options, all: true }, (err, addresses) => {
    if (err) return callback(err, "", 0);
    const list = addresses as unknown as { address: string; family: number }[];
    if (list.length === 0 || list.some((a) => !isPublicAddress(a.address))) return callback(new NotPublic(hostname), "", 0);
    if ((options as { all?: boolean }).all) return (callback as unknown as (e: null, a: typeof list) => void)(null, list);
    callback(null, list[0].address, list[0].family);
  });
};

/** One request, no redirects followed. What `safeFetch` is built on; a test can put its own in. */
export type Transport = (url: URL, init: { headers: Record<string, string>; signal: AbortSignal }) => Promise<Response>;

/** Over node's own http, so the connection goes to the address the lookup checked. */
const pinned: Transport = (url, init) =>
  new Promise<Response>((resolve, reject) => {
    const host = url.hostname.replace(/^\[|\]$/g, "");
    // A literal address never reaches the lookup, so it is judged here.
    if (isIP(host) && !isPublicAddress(host)) return reject(new NotPublic(host));
    const send = url.protocol === "https:" ? httpsRequest : httpRequest;
    const req = send(url, { method: "GET", headers: { ...init.headers, "accept-encoding": "gzip, deflate, br" }, lookup: publicLookup, signal: init.signal }, (res: IncomingMessage) => {
      const headers = new Headers();
      for (const [k, v] of Object.entries(res.headers)) if (v !== undefined && k !== "content-encoding" && k !== "content-length") headers.set(k, Array.isArray(v) ? v.join(", ") : v);
      // The length of what was sent, kept for the size check; the decoded body is counted as it is read.
      if (res.headers["content-length"] && !res.headers["content-encoding"]) headers.set("content-length", res.headers["content-length"]);
      const encoding = String(res.headers["content-encoding"] ?? "").toLowerCase();
      const decoder = encoding === "gzip" || encoding === "x-gzip" ? createGunzip() : encoding === "deflate" ? createInflate() : encoding === "br" ? createBrotliDecompress() : null;
      const body: Readable = decoder ? res.pipe(decoder) : res;
      if (decoder) res.on("error", (e) => decoder.destroy(e));
      const status = res.statusCode ?? 502;
      const empty = status === 204 || status === 304 || (status >= 300 && status < 400);
      if (empty) res.resume();
      resolve(new Response(empty ? null : (Readable.toWeb(body) as unknown as ReadableStream), { status, headers }));
    });
    req.on("error", reject);
    req.end();
  });

let transport: Transport = pinned;

/** Tests answer from memory: they put their own transport in, and `null` puts the real one back. */
export function setSafeFetchTransport(t: Transport | null): void {
  transport = t ?? pinned;
}

export interface SafeFetchOptions {
  timeoutMs: number;
  /** The most bytes of body read. A longer one is no answer. */
  maxBytes: number;
  accept?: string;
}

/**
 * GET a stranger's URL. The body and its content type, or null for anything else: not http(s), a
 * host that isn't public, a redirect too many, a status that isn't 2xx, a body over the limit, a
 * timeout, a network error. Never throws.
 */
export async function safeFetch(raw: string, opts: SafeFetchOptions, via: Transport = transport): Promise<{ body: Buffer; type: string | null } | null> {
  const signal = AbortSignal.timeout(opts.timeoutMs);
  try {
    let url = new URL(raw.trim());
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password) return null;
      const res = await via(url, { headers: opts.accept ? { accept: opts.accept } : {}, signal });
      if (res.status >= 300 && res.status < 400) {
        const next = res.headers.get("location");
        await res.body?.cancel().catch(() => {});
        if (!next) return null;
        url = new URL(next, url);
        continue;
      }
      if (!res.ok || !res.body) {
        await res.body?.cancel().catch(() => {});
        return null;
      }
      if (Number(res.headers.get("content-length") ?? 0) > opts.maxBytes) {
        await res.body.cancel().catch(() => {});
        return null;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      const reader = res.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > opts.maxBytes) {
          await reader.cancel().catch(() => {});
          return null;
        }
        chunks.push(Buffer.from(value));
      }
      return { body: Buffer.concat(chunks), type: res.headers.get("content-type") };
    }
    return null;
  } catch {
    return null;
  }
}
