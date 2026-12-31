import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { getHeapStatistics } from "node:v8";
import { existsSync, readFileSync, statfsSync, statSync } from "node:fs";
import { dirname, extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { isAddress, type Address, type Hex } from "viem";
import { addressCard, collectionCard, defaultCard, identityCard, imageData, previewVersion, statsCard } from "./og.js";
import { withMeta } from "./meta.js";
import { llmsTxt, plainBody, withBody } from "./plain.js";
import { OwnedNamesLookup } from "./ens-names.js";
import { fetchContent } from "./gateway.js";
import { readPicture } from "./pictures.js";
import { limitClassOf, limitHeaders, RateLimiter } from "./ratelimit.js";
import { attestationView, collectionView, findIdentity, listCollections, NotReady, type CollectionRow } from "./queries.js";
import type { ApiChain } from "./service.js";
import { healthResponse } from "./health.js";
import type { ProjectionStore } from "./projection.js";
import { overview as statsOverview, series as statsSeries } from "./stats.js";
import { ensLanding, handleApi, statsKeeping, toJson, type ApiResponse } from "./service.js";
import { epoch } from "./statements.js";

/** A wallet's .eth names, asked of enswhois with our key (ens-names.ts). One for the process: it keeps a minute's answers. */
const ownedNames = new OwnedNamesLookup({ apiKey: process.env.ENSWHOIS_API_KEY });

const here = dirname(fileURLToPath(import.meta.url));
const legacyUi = join(here, "..", "ui", "index.html");
/** The built explorer. On the box that is /srv/adapter/app/dist; APP_DIST overrides. */
const appDist = process.env.APP_DIST ?? join(here, "..", "..", "app", "dist");

/** index.html from the build, re-read when the file changes (a deploy rebuilds it). */
let template: { mtime: number; html: string } | null = null;
function shell(): string | null {
  const p = join(appDist, "index.html");
  if (!existsSync(p)) return null;
  const mtime = statSync(p).mtimeMs;
  if (!template || template.mtime !== mtime) template = { mtime, html: readFileSync(p, "utf8") };
  return template.html;
}

const TYPES: Record<string, string> = { ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon", ".woff2": "font/woff2", ".woff": "font/woff", ".map": "application/json", ".json": "application/json", ".txt": "text/plain" };

/** A built asset under APP_DIST, if the path names one. Caddy serves these in production; this
 *  is so the indexer's own port shows the complete page - tags and all - in development. */
function asset(pathname: string): { body: Buffer; type: string } | null {
  if (pathname === "/" || pathname.includes("..")) return null;
  const file = join(appDist, normalize(pathname));
  if (!file.startsWith(appDist) || !existsSync(file) || !statSync(file).isFile()) return null;
  return { body: readFileSync(file), type: TYPES[extname(file)] ?? "application/octet-stream" };
}

const TAGLINE = "Identity, profiles, and reviews for AI agents. Discover reputable AI agents and the wallets they operate.";
const CARD_TTL_MS = 5 * 60 * 1000;
const cards = new Map<string, { png: Buffer; at: number }>();

/** The live public sites, for the stats card, which adds every chain up the way the page does: a
 *  chain this server runs from its own log, the others from their public APIs. The same list the
 *  app keeps in chain.ts; a new chain goes in both. */
const PUBLIC_SITES = [
  { slug: "robinhood", chain: { id: 4663, label: "Robinhood Chain" }, host: "robinhood.adapterscan.com", testnet: false },
  { slug: "base", chain: { id: 8453, label: "Base" }, host: "base.adapterscan.com", testnet: false },
  { slug: "mainnet", chain: { id: 1, label: "Ethereum" }, host: "adapterscan.com", testnet: false },
  { slug: "sepolia", chain: { id: 11155111, label: "Sepolia" }, host: "testnet.adapterscan.com", testnet: true },
];

/**
 * Serve a list of running chains (runtime.ts) on one port: the API, the social cards, the page
 * shell with its tags, the crawlers' files. One chain is a chain's own site; several are the
 * multichain explorer. A request for a chain's own hostname (robinhood.adapterscan.com) sees only
 * that chain, so the old per-chain sites keep working from the same process.
 */
export interface ServerOptions {
  /** Chains that could not start: named in the health answer, served by nobody. */
  failed?: { slug: string; error: string }[];
  /** Where the databases, pictures and cache live, for the disk check. */
  dataDir?: string;
  /**
   * Keep API answers for a moment (`KeptAnswers`). For the process that answers from the chains'
   * files: an answer is good until a file changes. One that answers from the fold's own memory
   * (the demo, a test) has nothing to tell it that the fold moved, and keeps nothing.
   */
  keepAnswers?: boolean;
  /** How many processes answer for this site, this one included: each allows its share of a caller's allowance (ratelimit.ts). */
  workers?: number;
  /** Whether the stats thread is up for every chain it was given (stats-aside.ts), where this process has one: a health check. */
  statsThread?: () => boolean;
}

/**
 * The API's answers, kept for a moment. Every answer comes from the chains' files, and a file
 * changes when the indexer writes - a new block, a holder read - so an answer is good until one
 * of its chains' files has changed, and for five seconds at most. The same question from a
 * thousand callers in that time is worked out once: a list is tens of milliseconds of this one
 * thread and a collections page a hundred, which was the whole of what the site could answer.
 *
 * Kept by the bytes they take, the oldest dropped first. Only a 200 to a GET is kept, and nothing
 * whose asking is itself the point (`ens/<name>/changed`).
 *
 * The pages are kept the same way (`keptPages`): a page's HTML is the built shell with the tags
 * and the plain summary for what the path is about, which is a few lookups and a list - ten to
 * twenty milliseconds - and the same for everyone who asks for that path on that site.
 */
const KEEP_ANSWER_MS = 5_000;
const KEEP_ANSWER_BYTES = 48 * 1024 * 1024;
class Kept5s<T> {
  private readonly kept = new Map<string, { at: number; epochs: string; bytes: number; value: T }>();
  private bytes = 0;

  /** What says an answer for these chains is still good, or null where nothing can (a chain answered from memory). */
  private epochsOf(scope: ServedChain[]): string | null {
    let out = "";
    for (const c of scope) {
      if (!c.db) return null;
      out += `${epoch(c.db)},`;
    }
    return out;
  }

  get(scope: ServedChain[], key: string): T | undefined {
    const epochs = this.epochsOf(scope);
    const had = this.kept.get(key);
    return had && epochs !== null && had.epochs === epochs && Date.now() - had.at < KEEP_ANSWER_MS ? had.value : undefined;
  }

  put(scope: ServedChain[], key: string, value: T, size: number): void {
    const epochs = this.epochsOf(scope);
    if (epochs === null) return;
    const had = this.kept.get(key);
    if (had) this.bytes -= had.bytes;
    const bytes = size + key.length;
    this.kept.delete(key);
    this.kept.set(key, { at: Date.now(), epochs, bytes, value });
    this.bytes += bytes;
    for (const [oldKey, old] of this.kept) {
      if (this.bytes <= KEEP_ANSWER_BYTES) break;
      this.kept.delete(oldKey);
      this.bytes -= old.bytes;
    }
  }
}

class KeptAnswers {
  private readonly kept = new Kept5s<ApiResponse & { etag: string }>();

  async answer(scope: ServedChain[], subpath: string, make: () => Promise<ApiResponse>): Promise<ApiResponse & { etag?: string }> {
    if (/\/changed(\?|$)/.test(subpath)) return make();
    const key = `${scope.map((c) => c.slug).join(",")}|${subpath}`;
    const had = this.kept.get(scope, key);
    if (had) return had;
    const made = await make();
    if (made.status !== 200) return made;
    const answer = { ...made, etag: etagOf(made.body) };
    this.kept.put(scope, key, answer, Buffer.byteLength(made.body));
    return answer;
  }
}

/** A name for an answer's exact bytes: a browser that has them is told so (304) and not sent them again. */
const etagOf = (body: string | Buffer): string => `"${createHash("sha1").update(body).digest("base64url")}"`;

/** URLs in one sitemap file (the protocol allows 50,000), and how long a site's list of them is kept. */
const SITEMAP_URLS = 40_000;
const SITEMAP_TTL_MS = 60 * 60_000;
const sitemaps = new Map<string, { at: number; urls: string[] }>();

/** For an address's card: how many identities are bound to it, and how many statements of its stand. */
function countsFor(c: ServedChain, a: Address): { bound: number; statements: number } {
  if (c.readModel && (c.readModel.flush(), c.readModel.usable)) return { bound: c.readModel.count({ bound: a }), statements: c.readModel.statements({ attester: a, live: true }, 0).total };
  const store = c.store as ProjectionStore; // no tables: the fold's own store, walked
  return { bound: store.identitiesBoundTo(a).length, statements: [...store.attestations.values()].filter((s) => s.attester === a && !s.revoked).length };
}

/** The deployed commit: the deploy writes it to REVISION at the repo's root. */
const VERSION = (() => {
  try {
    return readFileSync(join(here, "..", "..", "REVISION"), "utf8").trim() || "unknown";
  } catch {
    return process.env.GIT_COMMIT ?? "unknown";
  }
})();

/** Disk and heap past these are a problem to hear about while there is still room to act. */
const DISK_FULL = 0.9;
const HEAP_FULL = 0.85;

/** What is wrong with the process itself; empty when nothing is. */
function processProblems(dataDir?: string): string[] {
  const out: string[] = [];
  const heap = getHeapStatistics();
  if (heap.used_heap_size > heap.heap_size_limit * HEAP_FULL) out.push(`memory: the heap is at ${Math.round((heap.used_heap_size / heap.heap_size_limit) * 100)}% of its limit`);
  if (dataDir) {
    try {
      const fs = statfsSync(dataDir);
      const used = 1 - fs.bavail / fs.blocks;
      if (fs.blocks > 0 && used > DISK_FULL) out.push(`disk: ${Math.round(used * 100)}% full`);
    } catch {
      // No reading is not a full disk.
    }
  }
  return out;
}

/**
 * A chain as the server needs it: what the API reads (service.ts), the hostname of its own site
 * if it has one, and what is wrong with it. In the indexing process that is a ChainRuntime, which
 * also has work to start; a process that only answers requests makes these from the chain's file.
 */
export interface ServedChain extends ApiChain {
  host?: string;
  testnet?: boolean;
  problems(): string[];
  start?(): void;
}

export function startServer(chains: ServedChain[], port: number, opts: ServerOptions = {}) {
  // A server keeps handing out a stats answer while it works out the next one (service.ts).
  statsKeeping.staleMs = 30 * 60_000;
  const startedAt = Date.now();
  for (const c of chains) c.start?.();
  /** The chains a request sees: its host's chain if the host is one's own site, else all of them. */
  const scopeFor = (host: string) => {
    const own = chains.filter((c) => c.host && c.host === host.split(":")[0]);
    return own.length ? own : chains;
  };
  const cardOf = (c: ServedChain) => ({ id: Number(c.chainId), label: c.label });
  /** What a collection's social card shows: its own picture, or its newest token's where it has none. */
  const collectionCardOf = (r: CollectionRow) => ({
    name: r.name,
    address: r.address,
    standardName: r.standardName,
    image: r.image ?? r.previews[0] ?? null,
    identities: r.identities,
    tokens: r.listing && (r.listing.state === "listed" || r.listing.state === "listing") && r.listing.tokens > 0 ? r.listing.tokens : null,
  });
  const limiter = new RateLimiter(undefined, undefined, opts.workers ?? 1);
  const keptAnswers = opts.keepAnswers ? new KeptAnswers() : null;
  const keptPages = opts.keepAnswers ? new Kept5s<string>() : null;
  // Our own calls to another of our sites go with the key, so the box isn't limited by itself.
  const ownKey: Record<string, string> = process.env.ADAPTER_API_KEY ? { "x-adapterscan-key": process.env.ADAPTER_API_KEY } : {};

  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    // A request line that isn't a path ("//") makes URL throw; unanswered, that ends the process.
    const url = (() => {
      try {
        return new URL(req.url ?? "/", "http://localhost");
      } catch {
        return null;
      }
    })();
    if (!url) {
      res.writeHead(400, { "content-type": "text/plain; charset=utf-8" });
      res.end("Bad request");
      return;
    }
    const host = (req.headers["x-forwarded-host"] as string | undefined) ?? req.headers.host ?? "localhost";
    const proto = (req.headers["x-forwarded-proto"] as string | undefined) ?? (host.startsWith("localhost") || host.startsWith("127.") ? "http" : "https");
    const origin = `${proto}://${host}`;
    // ---- is it working? For the monitor outside the box (health.ts): each thing the site needs,
    // checked, behind the bearer token in HEALTH_TOKEN. Before the fair-use limit, so the check
    // itself is never the thing refused.
    if (url.pathname === "/api/health") {
      const seen = scopeFor(host);
      const { code, body } = await healthResponse(seen, req.headers.authorization, {
        token: process.env.HEALTH_TOKEN, failed: opts.failed, dataDir: opts.dataDir, version: VERSION,
        ownedNames: seen.some((c) => c.ens) ? ownedNames.health : undefined,
        statsThread: opts.statsThread?.(),
        service: process.env.HEALTH_SERVICE ?? (seen.every((c) => c.testnet) ? "adapterscan-testnet" : "adapterscan"),
      });
      res.writeHead(code, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(body);
      return;
    }
    // ---- is it up? The plain yes or no a deploy waits on: 200, or 503. Open, and so it says
    // nothing more - except to the box itself, which is told why (a deploy prints it).
    if (url.pathname === "/api/ready") {
      const seen = scopeFor(host);
      const problems = [
        ...(opts.failed ?? []).map((f) => ({ chain: f.slug, problem: `could not start: ${f.error}` })),
        ...seen.flatMap((c) => c.problems().map((problem) => ({ chain: c.slug, problem }))),
        ...processProblems(opts.dataDir).map((problem) => ({ chain: null, problem })),
      ];
      const ours = limiter.callerOf(req) === null;
      res.writeHead(problems.length ? 503 : 200, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(toJson({
        ready: problems.length === 0,
        ...(ours ? {
          problems,
          chains: seen.map((c) => { const s = c.status(); return { chain: c.slug, state: s.state, syncedTo: s.syncedTo, head: s.head, lastSyncAt: s.lastSyncAt, watcher: s.watcher ?? null }; }),
          uptimeSeconds: Math.round((Date.now() - startedAt) / 1000),
        } : {}),
      }));
      return;
    }
    // The fair-use limit (ratelimit.ts): every answer says what's left; over it, a 429 and when to come back.
    const cls = limitClassOf(url.pathname, url.search);
    const verdict = cls ? limiter.check(limiter.callerOf(req), cls) : null;
    const limited = verdict ? limitHeaders(verdict) : {};
    // Set once the request is known to be for a page: the HTML it is answered with is kept under this.
    let pageKey: string | null = null;
    const send = (status: number, type: string, body: string | Buffer, extra: Record<string, string> = {}) => {
      if (pageKey && keptPages && status === 200 && type === "text/html" && typeof body === "string") keptPages.put(scopeFor(host), pageKey, body, Buffer.byteLength(body));
      res.writeHead(status, { "content-type": type, ...limited, ...extra });
      res.end(body);
    };
    if (verdict && !verdict.ok) {
      return send(429, "application/json", JSON.stringify({ error: "rate limited", retryAfterSeconds: verdict.retryAfterSeconds, limitPerMinute: verdict.limit, docs: `${origin}/llms.txt` }), {
        "access-control-allow-origin": "*",
        "access-control-expose-headers": "retry-after, ratelimit-limit, ratelimit-remaining, ratelimit-reset",
      });
    }
    const cached = async (key: string, render: () => Promise<Buffer>) => {
      const hit = cards.get(key);
      if (hit && Date.now() - hit.at < CARD_TTL_MS && !key.startsWith("stats:")) return hit.png;
      const png = await render();
      for (const [oldKey, entry] of cards) if (Date.now() - entry.at >= CARD_TTL_MS) cards.delete(oldKey);
      if (cards.size >= 500) cards.delete(cards.keys().next().value!);
      cards.set(key, { png, at: Date.now() });
      return png;
    };
    const pngHeaders = { "cache-control": "no-cache" };
    const scope = scopeFor(host);
    // "on Base" where the page is about one chain; nothing where it spans several.
    const onScope = scope.length === 1 ? ` on ${scope[0].label}` : "";

    try {
      // ---- a wallet's .eth names, for the wizard's list: asked of enswhois (ens-names.ts), on the site that has Ethereum.
      const named = /^\/api\/ens-names\/(0x[0-9a-fA-F]{40})\/?$/.exec(url.pathname);
      if (named && scope.some((s) => s.ens)) {
        const cors = { "access-control-allow-origin": "*", "access-control-expose-headers": "retry-after, ratelimit-limit, ratelimit-remaining, ratelimit-reset" };
        try {
          return send(200, "application/json", JSON.stringify(await ownedNames.of(named[1])), { ...cors, "cache-control": "private, max-age=60" });
        } catch {
          return send(502, "application/json", JSON.stringify({ error: "the names couldn't be looked up just now" }), cors);
        }
      }

      // ---- the API
      if (url.pathname.startsWith("/api/")) {
        const subpath = url.pathname.slice("/api/".length) + url.search;
        const asked = () => handleApi(scope, subpath);
        const { status, body, type, headers, etag: keptTag }: ApiResponse & { etag?: string } = keptAnswers && req.method === "GET" ? await keptAnswers.answer(scope, subpath, asked) : await asked();
        const cors = { "access-control-allow-origin": "*", "access-control-expose-headers": "retry-after, ratelimit-limit, ratelimit-remaining, ratelimit-reset" };
        if (status !== 200) return send(status, type ?? "application/json", body, { ...headers, ...cors });
        // What a cache between us and the caller may do: a browser asks each time (and is told
        // "you have it" when it does), a shared cache may hand an answer on for a few seconds.
        const etag = keptTag ?? etagOf(body);
        const caching = { "cache-control": "public, max-age=0, s-maxage=5, stale-while-revalidate=30", ...headers, etag };
        if (req.headers["if-none-match"] === etag) {
          res.writeHead(304, { ...limited, ...caching, ...cors });
          res.end();
          return;
        }
        return send(status, type ?? "application/json", body, { ...caching, ...cors });
      }

      // ---- content-addressed images, from our gateway cache (see gateway.ts). Immutable by
      // construction, so the browser may keep them forever. Images only: this is not an open proxy.
      let c: RegExpExecArray | null;
      if ((c = /^\/(ipfs|ar)\/([A-Za-z0-9._~!$&'()*+,;=:@%\/-]+)$/.exec(url.pathname)) && !c[2].includes("..")) {
        const got = await fetchContent(c[1] as "ipfs" | "ar", c[2], true, (content) => /^image\//.test(content.type));
        if (!got) return send(404, "text/plain", "not available from any gateway right now");
        if (!/^image\//.test(got.type)) return send(415, "text/plain", "not an image");
        return send(200, got.type, got.body, { "cache-control": "public, max-age=31536000, immutable", "x-content-type-options": "nosniff" });
      }

      // ---- our copies of the pictures (pictures.ts). Saved by the worker; a request only reads the disk.
      if ((c = /^\/pic\/([0-9a-f]{40})\.webp$/.exec(url.pathname))) {
        const pic = await readPicture(c[1]);
        if (!pic) return send(404, "text/plain", "no copy of this picture yet");
        // A web picture is saved again after a day, so a day is as long as a browser may keep it.
        return send(200, "image/webp", pic, { "cache-control": "public, max-age=86400", "x-content-type-options": "nosniff" });
      }

      // ---- built assets (production: Caddy serves these; here for a complete local preview)
      const file = asset(url.pathname);
      if (file) return send(200, file.type, file.body, { "cache-control": "public, max-age=31536000, immutable" });

      // ---- social cards
      let m: RegExpExecArray | null;
      if ((m = /^\/og\/identity\/(0x[0-9a-fA-F]{64})\.png$/.exec(url.pathname))) {
        const found = findIdentity(scope, m[1]);
        if (!found) return send(404, "text/plain", "no such identity");
        const { c, id } = found;
        c.views.requestCardRefresh(id);
        const v = c.views.view(id);
        const image = await imageData(v.image);
        const version = previewVersion(host, cardOf(c), v, image);
        const png = await cached(`identity:${id.ubid}:${version}`, () =>
          identityCard(host, cardOf(c), {
            name: v.agentName ?? v.subjectLabel,
            ubid: id.ubid,
            standardName: v.standardName,
            agentIds: id.agentIds.slice(-1).map(String),
            claimed: id.claimed,
            image,
            ratingAverage: v.reputation.ratingAverage,
            raters: v.reputation.ratings.length,
            reviews: v.reputation.reviews.length,
            transactions: v.reputation.interactions.length,
            stars: v.reputation.stars,
          }),
        );
        return send(200, "image/png", png, pngHeaders);
      }
      if ((m = /^\/og\/collection\/([a-z0-9-]+)\/(0x[0-9a-fA-F]{40})\.png$/.exec(url.pathname))) {
        const c = scope.find((x) => x.slug === m![1]);
        const row = c ? collectionView([c], m[2])[0] : undefined;
        if (!c || !row) return send(404, "text/plain", "no such collection");
        const card = collectionCardOf(row);
        const png = await cached(`collection:${c.slug}:${row.address}:${previewVersion(host, cardOf(c), card)}`, () => collectionCard(host, cardOf(c), card));
        return send(200, "image/png", png, pngHeaders);
      }
      if ((m = /^\/og\/address\/(0x[0-9a-fA-F]{40})\.png$/.exec(url.pathname))) {
        const a = m[1].toLowerCase() as Address;
        // Every chain the address is on: its first answer for what it is, the counts added up.
        const per = scope.map((c) => ({
          c,
          w: c.store.resolveWallet(a),
          ...countsFor(c, a),
        }));
        const present = per.filter((p) => p.w || p.bound || p.statements);
        const w = present.find((p) => p.w?.self || p.w?.designation)?.w ?? null;
        const bound = per.reduce((n, p) => n + p.bound, 0);
        const statements = per.reduce((n, p) => n + p.statements, 0);
        const pills = (present.length ? present : per).map((p) => cardOf(p.c));
        const png = await cached(`address:${scope.map((c) => c.slug).join(",")}:${a}:${previewVersion(host, pills, !!w?.self, w?.designation, w?.verified, bound, statements)}`, () =>
          addressCard(host, pills.length === 1 ? pills[0] : pills, {
            address: a,
            isAgent: !!w?.self,
            operates: w?.designation ? (w.verified ? "verified" : "claimed") : "no",
            bound,
            statements,
          }),
        );
        return send(200, "image/png", png, pngHeaders);
      }
      if (url.pathname === "/og/stats.png") {
        // The last 90 days, by week. On the stats host every selected chain is added up: this
        // chain from its own log, the others from their public APIs. Elsewhere, this chain alone.
        const now = Math.floor(Date.now() / 1000) + 1;
        const window = { from: now - 90 * 86400, to: now };
        // The stats host, or a server running several chains, adds up every mainnet (or ?chains=);
        // a chain's own site shows that chain.
        const across = host.startsWith("stats.") || scope.length > 1;
        const pick = url.searchParams.get("chains")?.split(",");
        const local = (id: number) => scope.find((c) => Number(c.chainId) === id && c.db);
        const wanted = across ? PUBLIC_SITES.filter((s) => (pick ? pick.includes(s.slug) : !s.testnet)) : PUBLIC_SITES.filter((s) => local(s.chain.id));
        const sites = wanted.length ? wanted : PUBLIC_SITES.filter((s) => local(s.chain.id));
        const key = `stats:${host}:${sites.map((s) => s.slug).join(",")}:${now}`;
        const png = await cached(key, async () => {
          const parts = await Promise.all(
            sites.map(async (s) => {
              const c = local(s.chain.id);
              if (c?.db) {
                const o = statsOverview(c.db, c.store, window);
                const w = statsSeries(c.db, "identities", "week", window).series[0].points;
                return { identities: o.figures.identities.value, projects: o.figures.projects.value, attestations: o.figures.attestations.value, weekly: w };
              }
              try {
                const q = `from=${window.from}&to=${window.to}`;
                const [o, w] = await Promise.all([
                  fetch(`https://${s.host}/api/stats/overview?${q}`, { signal: AbortSignal.timeout(4000), headers: ownKey }).then((r) => r.json()),
                  fetch(`https://${s.host}/api/stats/series?metric=identities&bucket=week&${q}`, { signal: AbortSignal.timeout(4000), headers: ownKey }).then((r) => r.json()),
                ]);
                return { identities: o.figures.identities.value as number, projects: o.figures.projects.value as number, attestations: o.figures.attestations.value as number, weekly: w.series[0].points as { t: string; v: number }[] };
              } catch {
                return null;
              }
            }),
          );
          const got = parts.filter((p): p is NonNullable<typeof p> => p !== null);
          const byWeek = new Map<string, number>();
          for (const p of got) for (const pt of p.weekly) byWeek.set(pt.t, (byWeek.get(pt.t) ?? 0) + pt.v);
          const chainsShown = sites.filter((_, i) => parts[i] !== null).map((s) => s.chain);
          return statsCard(host, chainsShown.length ? chainsShown : scope.map(cardOf), {
            identities: got.reduce((a, p) => a + p.identities, 0),
            projects: got.reduce((a, p) => a + p.projects, 0),
            attestations: got.reduce((a, p) => a + p.attestations, 0),
            weekly: [...byWeek].sort(([a], [b]) => (a < b ? -1 : 1)).map(([t, v]) => ({ t, v })),
            windowLabel: `Last 90 days${chainsShown.length > 1 ? ` across ${chainsShown.length} chains` : chainsShown.length === 1 ? ` on ${chainsShown[0].label}` : ""}`,
          });
        });
        return send(200, "image/png", png, pngHeaders);
      }
      if (url.pathname === "/og/default.png") {
        const identities = scope.reduce((n, c) => n + c.store.counts().identities, 0);
        const attestations = scope.reduce((n, c) => n + c.store.counts().attestations, 0);
        const png = await cached(`default:${previewVersion(host, scope.map(cardOf), identities, attestations)}`, () =>
          defaultCard(host, scope.length === 1 ? cardOf(scope[0]) : scope.map(cardOf), { identities, attestations }),
        );
        return send(200, "image/png", png, pngHeaders);
      }

      // ---- crawlers' housekeeping
      if (url.pathname === "/llms.txt") return send(200, "text/plain; charset=utf-8", llmsTxt(origin, scope));
      if (url.pathname === "/robots.txt") return send(200, "text/plain", `User-agent: *\nAllow: /\nSitemap: ${origin}/sitemap.xml\n`);
      // A sitemap holds 50,000 URLs at most, and there is a page per identity: /sitemap.xml is
      // an index of /sitemap-<n>.xml files of SITEMAP_URLS each, newest identities last. The
      // paths are worked out once an hour per site, not on every crawl.
      const part = /^\/sitemap-(\d+)\.xml$/.exec(url.pathname);
      if (url.pathname === "/sitemap.xml" || part) {
        const key = scope.map((c) => c.slug).join(",");
        let paths = sitemaps.get(key);
        if (!paths || Date.now() - paths.at > SITEMAP_TTL_MS) {
          paths = { at: Date.now(), urls: [
            "/",
            "/attestations",
            "/collections",
            ...(scope.some((c) => c.ens) ? ["/ens"] : []),
            ...listCollections(scope, new URLSearchParams({ limit: "200" })).items.map((r) => `/collection/${r.chain}/${r.address}`),
            ...scope.flatMap((c) => (c.readModel?.usable ? c.readModel.ubids() : [...c.store.identityRefs()].map((i) => i.ubid)).map((u) => `/identity/${u}`)),
          ] };
          sitemaps.set(key, paths);
        }
        const files = Math.max(1, Math.ceil(paths.urls.length / SITEMAP_URLS));
        const headers = { "cache-control": "public, max-age=3600" };
        if (!part) {
          const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${Array.from({ length: files }, (_, i) => `  <sitemap><loc>${origin}/sitemap-${i + 1}.xml</loc></sitemap>`).join("\n")}\n</sitemapindex>\n`;
          return send(200, "application/xml", xml, headers);
        }
        const n = Number(part[1]);
        if (n < 1 || n > files) return send(404, "text/plain", "no such sitemap");
        const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${paths.urls.slice((n - 1) * SITEMAP_URLS, n * SITEMAP_URLS).map((u) => `  <url><loc>${origin}${u}</loc></url>`).join("\n")}\n</urlset>\n`;
        return send(200, "application/xml", xml, headers);
      }

      // ---- /agents/<name>: an ENS name's agent, where ens8004.xyz had it. The profile if the name
      // has one, the wizard opened on the name if it doesn't.
      if ((m = /^\/agents\/([^/]+)\/?$/.exec(url.pathname))) {
        const to = ensLanding(scope, m[1]);
        if (to) return send(302, "text/plain", "", { location: to, "cache-control": "no-cache" });
      }

      // ---- the page shell, with tags for what the path is about. Kept a moment, like an API answer:
      // the same for everyone asking for this path on this site.
      if (keptPages && req.method === "GET" && url.pathname.length <= 200) {
        // The stats host's page is about the chains its link names; nothing else in a page comes from the query.
        const key = `${origin}|${url.pathname}|${url.searchParams.get("chains") ?? ""}`;
        const had = keptPages.get(scope, key);
        if (had !== undefined) return send(200, "text/html", had);
        pageKey = key;
      }
      const built = shell();
      if (!built) {
        if (url.pathname === "/" || url.pathname === "/index.html") return send(200, "text/html", readFileSync(legacyUi, "utf8"));
        return send(404, "application/json", JSON.stringify({ error: "not found" }));
      }
      // A few lines about what the path is about, for a fetch that runs no JavaScript (plain.ts).
      const html = withBody(built, plainBody(scope, url.pathname));
      const pageUrl = `${origin}${url.pathname}`;
      // /identity/<ubid>, and /identity/<ubid>/history: the same profile, opened on its history.
      if ((m = /^\/identity\/(0x[0-9a-fA-F]{64})(\/history)?$/.exec(url.pathname))) {
        const onHistory = !!m[2];
        const found = findIdentity(scope, m[1]);
        if (found) {
          const { id } = found;
          found.c.views.requestCardRefresh(id);
          const chain = found.c.label;
          const v = found.c.views.view(id);
          const name = v.agentName ?? v.subjectLabel;
          const rep = v.reputation;
          const bits = [
            rep.ratingAverage !== null ? `rated ${Math.round(rep.ratingAverage)}/100 by ${rep.ratings.length}` : "not yet rated",
            `${rep.reviews.length} ${rep.reviews.length === 1 ? "review" : "reviews"}`,
            `${rep.interactions.length} ${rep.interactions.length === 1 ? "transaction" : "transactions"}`,
            id.agentIds.length ? `ERC-8004 #${id.agentIds.at(-1)}` : "counterfactual claim",
          ];
          return send(200, "text/html", withMeta(html, {
            title: `${onHistory ? `History of ${name}` : name} · Agent Identity on ${chain} · Adapterscan`,
            description: `${onHistory ? `Every event behind ${name} on ${chain}, newest first. ` : ""}${name} on ${chain}: ${bits.join(", ")}. ${v.card?.description ? v.card.description.slice(0, 140) : "Identity, profiles, and reviews for AI agents."}`,
            url: pageUrl,
            image: `${origin}/og/identity/${id.ubid}.png?v=${previewVersion(host, cardOf(found.c), v, await imageData(v.image))}`,
            type: "profile",
          }));
        }
      }
      if (url.pathname === "/stats" || host.startsWith("stats.")) {
        const onStatsHost = host.startsWith("stats.");
        const where = onStatsHost ? "" : onScope;
        const chainsParam = onStatsHost && url.searchParams.get("chains") ? `?chains=${encodeURIComponent(url.searchParams.get("chains")!)}` : "";
        return send(200, "text/html", withMeta(html, {
          title: `Adapter usage${where} · Adapterscan`,
          description: `How used the adapter is${where}: identities created, ERC-8004 registrations, counterfactual claims, attestations and attesters over time, and the projects behind them.`,
          url: pageUrl,
          image: `${origin}/og/stats.png${chainsParam}`,
        }));
      }
      if ((m = /^\/attestation\/(0x[0-9a-fA-F]{64})$/.exec(url.pathname))) {
        const v = attestationView(scope, m[1].toLowerCase() as Hex);
        if (v) {
          const chain = scope.find((c) => c.slug === v.chain)!.label;
          const about = v.target ? (v.target.agentName ?? v.target.subjectLabel) : `${v.ubid.slice(0, 10)}…`;
          const kind = v.typeName.toLowerCase().replace("_", " ");
          return send(200, "text/html", withMeta(html, {
            title: `A ${kind} about ${about} · Agent Identity on ${chain} · Adapterscan`,
            description: `${v.revoked ? "Revoked" : "Live"} ${kind} about ${about} on ${chain}, by ${v.attester.slice(0, 10)}…, block ${v.order.blockNumber}. The statement, who made it, and how its id verifies.`,
            url: pageUrl,
            image: v.target ? `${origin}/og/identity/${v.ubid}.png` : `${origin}/og/default.png`,
            type: "website",
          }));
        }
      }
      if ((m = /^\/collection\/([a-z0-9-]+)\/(0x[0-9a-fA-F]{40})$/.exec(url.pathname))) {
        const c = scope.find((x) => x.slug === m![1]);
        const row = c ? collectionView([c], m[2])[0] : undefined;
        if (c && row) {
          return send(200, "text/html", withMeta(html, {
            title: `${row.name} · Collection on ${c.label} · Adapterscan`,
            description: `${row.name} on ${c.label}: ${row.identities.toLocaleString("en")} agent ${row.identities === 1 ? "profile" : "profiles"} bound to its tokens. ${row.description ? row.description.slice(0, 140) : TAGLINE}`,
            url: pageUrl,
            image: `${origin}/og/collection/${c.slug}/${row.address}.png?v=${previewVersion(host, cardOf(c), collectionCardOf(row)).slice(0, 16)}`,
          }));
        }
      }
      if (url.pathname === "/ens" && scope.some((c) => c.ens)) {
        return send(200, "text/html", withMeta(html, {
          title: "ENS agents · Adapterscan",
          description: `.eth names that are agents, on Ethereum. Bind yours, or look one up. ${TAGLINE}`,
          url: pageUrl,
          image: `${origin}/og/default.png`,
        }));
      }
      if (url.pathname === "/collections") {
        return send(200, "text/html", withMeta(html, {
          title: `Collections${onScope} · Adapterscan`,
          description: `The collections agent profiles are bound to${onScope}, the most agents first. ${TAGLINE}`,
          url: pageUrl,
          image: `${origin}/og/default.png`,
        }));
      }
      if ((m = /^\/address\/(0x[0-9a-fA-F]{40})$/.exec(url.pathname)) && isAddress(m[1])) {
        const a = m[1].toLowerCase();
        return send(200, "text/html", withMeta(html, {
          title: `${a.slice(0, 10)}…${a.slice(-6)} · Agent Identity${onScope} · Adapterscan`,
          description: `What ${a} is, holds, operates and has said${onScope}. ${TAGLINE}`,
          url: pageUrl,
          image: `${origin}/og/address/${a}.png`,
          type: "profile",
        }));
      }
      return send(200, "text/html", withMeta(html, {
        title: `Agent Identity${onScope} · Adapterscan`,
        description: TAGLINE,
        url: pageUrl,
        image: `${origin}/og/default.png`,
      }));
    } catch (err) {
      // The tables being rebuilt under a process that only reads them is a pause, not a failure.
      if (err instanceof NotReady) return send(503, "application/json", JSON.stringify({ error: err.message }), { "retry-after": "5" });
      send(500, "application/json", JSON.stringify({ error: String(err) }));
    }
  };
  // Whatever a request throws, anywhere in its handling, is that request's 500 and a line in the
  // log - never an unanswered socket, and never the end of the process.
  const server = createServer((req, res) => {
    handle(req, res).catch((err) => {
      console.error(`Request failed: ${req.method} ${req.url}`, err);
      try {
        if (res.headersSent) return void res.end();
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "internal error" }));
      } catch {
        res.destroy();
      }
    });
  });
  server.listen(port);
  return server;
}
