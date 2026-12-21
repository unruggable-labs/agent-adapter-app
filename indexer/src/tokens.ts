import type { DatabaseSync } from "node:sqlite";
import type { Address, PublicClient } from "viem";
import { contractAnswered, readJson, toBrowserUrl } from "./images.js";
import { warmPictures } from "./pictures.js";
import type { ProjectionStore } from "./projection.js";
import { withRpcWorkload } from "./rpc-budget.js";
import { Standard } from "./ubid.js";
import { epoch, statement } from "./statements.js";

/**
 * Every token of a collection, not only the ones with a record: which exist and who holds each.
 *
 * The adapter only speaks of tokens someone has bound, so a collection's page had nothing to show
 * for the rest - and a holder whose project never built a way to bind had nowhere to start. This
 * lists the whole collection, so the page can show the unbound tokens with a way to bind them.
 *
 * Only ERC-721 collections that already carry a record are listed, never collections in general.
 * The list is read from the contract as it is now, because ERC-721 has no standard way to ask
 * "which tokens exist" and the public RPCs don't serve old logs (a scan of the mint events from
 * the deploy block needs an archive node). So, in order:
 *
 *   1. ERC-721 Enumerable: `tokenByIndex` gives the ids.
 *   2. Otherwise the ids are tried in sequence - `ownerOf(0)`, `ownerOf(1)`, … - until the tokens
 *      found reach `totalSupply`, or a long run of ids answers nothing. Most collections count up.
 *   3. A collection whose ids don't count up (hashes, packed data) can't be listed: `unlisted`.
 *      Its holders still bind by typing a token id.
 *
 * `ownerOf` goes through Multicall3 where the chain has one, so a few hundred tokens are one RPC
 * call. After the first listing the collection watcher's Transfer events keep the holders current
 * (watch.ts hands them over), and the whole list is read again once a week as the backstop for a
 * missed event - or at once when the watcher skipped ahead. Weekly, not daily: a re-read costs as
 * much as the first listing, and a hundred collections a day would take a large share of the
 * enrichment allowance the cards also live on.
 *
 * A token's name and picture are not read with the list - that is one document fetch per token.
 * They are read when a page shows the token (the request only queues them; the read is this
 * worker's), a page at a time, and kept. Until then a tile shows the collection's picture.
 *
 * Everything is kept in the network's SQLite file beside the event log, a copy of the chain like
 * the rest of it: deleting it costs re-reads, never data.
 */

export type ListingState = "listing" | "listed" | "unlisted" | "toobig";

export interface TokenFact {
  holder: Address;
  name: string | null;
  image: string | null;
  /** When its metadata was last read, or null if never. */
  metaAt: number | null;
}

interface Listing {
  state: ListingState;
  method: "enumerable" | "sequential" | null;
  supply: number | null;
  /** The next index (enumerable) or token id (sequential) to read. */
  cursor: number;
  /** Batches in a row that found nothing (sequential). */
  empty: number;
  /** Tokens this listing found by asking the contract, as opposed to hearing of them in a transfer. */
  probed?: number;
  /** When a full listing last finished, or null if none has. */
  listedAt: number | null;
  /** When it was last found unlistable or too big. */
  checkedAt: number;
}

export interface TokenInventoryOptions {
  canReadRpc: () => boolean;
  /** Reads per Multicall3 call. */
  batch: number;
  /** Token URIs per Multicall3 call: an on-chain picture makes each one heavy. */
  metaBatch: number;
  /** Collections with more tokens than this are not listed: each token is a holder read, a hundred thousand of them is five hundred requests a listing. */
  maxTokens: number;
  /** A listed collection is read again after this. */
  resweepMs: number;
  /** An unlistable or too-big collection is looked at again after this. */
  recheckMs: number;
  /** Batches in a row with no token before the sequence is taken to have ended. */
  emptyBatches: number;
  /** Tokens waiting for their metadata, at most. */
  maxQueued: number;
  /** Metadata documents fetched at once. */
  metaConcurrency: number;
  /** A token whose metadata was read is not read again for this long. */
  metaStaleMs: number;
  log: (line: string) => void;
}

const SCHEMA = "1";
const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";
const ENUMERABLE = "0x780e9d63";
const ABI = [
  { type: "function", name: "supportsInterface", stateMutability: "view", inputs: [{ type: "bytes4" }], outputs: [{ type: "bool" }] },
  { type: "function", name: "totalSupply", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
  { type: "function", name: "tokenByIndex", stateMutability: "view", inputs: [{ type: "uint256" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "ownerOf", stateMutability: "view", inputs: [{ type: "uint256" }], outputs: [{ type: "address" }] },
  { type: "function", name: "tokenURI", stateMutability: "view", inputs: [{ type: "uint256" }], outputs: [{ type: "string" }] },
] as const;
type Call = { address: Address; abi: typeof ABI; functionName: "supportsInterface" | "totalSupply" | "tokenByIndex" | "ownerOf" | "tokenURI"; args?: readonly unknown[] };
/** One-call-each reads in flight at once, where there is no Multicall3. */
const FALLBACK_CONCURRENCY = 5;
const firstLine = (e: unknown) => (e instanceof Error ? e.message.split("\n")[0] : String(e));
const text = (v: unknown, max: number) => (typeof v === "string" && v.trim().length > 0 ? v.trim().slice(0, max) : null);

/**
 * The token lists, to whoever only reads them: where a collection's list stands, its token ids,
 * one token's holder and name, and a way to say "these are on a page, read their names" - which
 * the worker acts on, never the request. TokenInventory answers from memory; SqlTokens from the
 * same tables.
 */
export interface TokenRead {
  listing(address: Address): { state: ListingState; tokens: number } | null;
  ids(address: Address): bigint[];
  token(address: Address, tokenId: bigint): TokenFact | null;
  wantMetadata(address: Address, tokenIds: bigint[]): void;
}

/**
 * The token lists read from the chain's file. A collection's tokens are read whole the first time
 * one is asked about (a list page asks about every one: its holder to filter by, its name to
 * search) and kept until the file changes.
 */
export class SqlTokens implements TokenRead {
  private kept: { address: Address; at: number; tokens: Map<bigint, TokenFact>; ids: bigint[] }[] = [];

  constructor(
    private readonly db: DatabaseSync,
    /** Where "read these tokens' names" goes: to the worker, in another process. */
    private readonly want: (address: Address, tokenIds: bigint[]) => void = () => {},
  ) {}

  listing(address: Address): { state: ListingState; tokens: number } | null {
    const l = this.db.prepare("SELECT state, listed_at FROM token_listings WHERE address = ?").get(address) as { state: ListingState; listed_at: number | null } | undefined;
    if (!l) return null;
    const tokens = (this.db.prepare("SELECT COUNT(*) AS n FROM collection_tokens WHERE address = ?").get(address) as { n: number }).n;
    return { state: l.listed_at !== null && l.state === "listing" ? "listed" : l.state, tokens };
  }

  ids(address: Address): bigint[] {
    return this.of(address).ids;
  }

  token(address: Address, tokenId: bigint): TokenFact | null {
    return this.of(address).tokens.get(tokenId) ?? null;
  }

  wantMetadata(address: Address, tokenIds: bigint[]): void {
    if (tokenIds.length) this.want(address, tokenIds);
  }

  private of(address: Address) {
    const at = epoch(this.db);
    let k = this.kept.find((x) => x.address === address);
    if (k && k.at === at) return k;
    const tokens = new Map<bigint, TokenFact>();
    for (const r of this.db.prepare("SELECT token_id, holder, name, image, meta_at FROM collection_tokens WHERE address = ?").iterate(address) as Iterable<{ token_id: string; holder: Address; name: string | null; image: string | null; meta_at: number | null }>) {
      tokens.set(BigInt(r.token_id), { holder: r.holder, name: r.name, image: r.image, metaAt: r.meta_at });
    }
    k = { address, at, tokens, ids: [...tokens.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)) };
    // A few collections at most: a page of one, then another.
    this.kept = [k, ...this.kept.filter((x) => x.address !== address)].slice(0, 4);
    return k;
  }
}

export class TokenInventory implements TokenRead {
  readonly opts: TokenInventoryOptions;
  private readonly listings = new Map<Address, Listing>();
  /**
   * The tokens. With a file they are in the file - there are hundreds of thousands, about 130 MB
   * held in memory across the mainnets - and here is only how many each collection has (`counts`).
   * Without one (a test, the demo) they are all here.
   */
  private readonly tokens = new Map<Address, Map<bigint, TokenFact>>();
  private readonly counts = new Map<Address, number>();
  /** Token ids in order, per collection: built when asked for, dropped when the set changes. */
  private readonly sorted = new Map<Address, bigint[]>();
  /** The tokens a running listing has seen: what it didn't see is gone when it finishes. Not stored - a restart starts the listing again. */
  private readonly seen = new Map<Address, Set<bigint>>();
  /** Listed collections to read again now: the watcher skipped ahead, so transfers may have been missed. */
  private readonly due = new Set<Address>();
  private wanted: Address[] = [];
  private wantedSize = -1;
  private multicall: boolean;
  private working = false;
  private queue = new Map<string, { address: Address; tokenId: bigint }>();
  private readingMeta = false;

  constructor(
    private readonly store: ProjectionStore,
    private readonly client: PublicClient,
    private readonly db: DatabaseSync | null = null,
    opts: Partial<TokenInventoryOptions> = {},
  ) {
    this.opts = {
      canReadRpc: () => true, batch: 200, metaBatch: 24, maxTokens: 250_000, resweepMs: 7 * 24 * 60 * 60_000, recheckMs: 7 * 24 * 60 * 60_000,
      emptyBatches: 3, maxQueued: 500, metaConcurrency: 4, metaStaleMs: 7 * 24 * 60 * 60_000, log: () => {}, ...opts,
    };
    this.multicall = Boolean(client.chain?.contracts?.multicall3?.address);
    if (!db) return;
    const version = (() => {
      try {
        return (db.prepare("SELECT value FROM token_meta WHERE key = 'schema'").get() as { value: string } | undefined)?.value;
      } catch {
        return undefined;
      }
    })();
    if (version !== undefined && version !== SCHEMA) db.exec("DROP TABLE IF EXISTS token_listings; DROP TABLE IF EXISTS collection_tokens; DROP TABLE IF EXISTS token_meta;");
    db.exec(`
      CREATE TABLE IF NOT EXISTS token_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS token_listings (address TEXT PRIMARY KEY, state TEXT NOT NULL, method TEXT, supply INTEGER, listed_at INTEGER, checked_at INTEGER NOT NULL) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS collection_tokens (address TEXT NOT NULL, token_id TEXT NOT NULL, holder TEXT NOT NULL, name TEXT, image TEXT, meta_at INTEGER, PRIMARY KEY (address, token_id)) WITHOUT ROWID;
    `);
    db.prepare("INSERT OR REPLACE INTO token_meta (key, value) VALUES ('schema', ?)").run(SCHEMA);
    for (const r of db.prepare("SELECT address, state, method, supply, listed_at, checked_at FROM token_listings").all() as { address: Address; state: ListingState; method: Listing["method"]; supply: number | null; listed_at: number | null; checked_at: number }[]) {
      // A listing that was under way starts again: what it had seen isn't kept.
      this.listings.set(r.address, { state: r.state, method: r.method, supply: r.supply, cursor: 0, empty: 0, listedAt: r.listed_at, checkedAt: r.checked_at });
    }
    // A list that grew past the limit (transfers used to add to it without one) is dropped before
    // anything is read: millions of rows in memory is a process that can't start.
    for (const r of db.prepare("SELECT address, COUNT(*) AS n FROM collection_tokens GROUP BY address HAVING n > ?").all(this.opts.maxTokens) as { address: Address; n: number }[]) this.tooBig(r.address, r.n, Date.now());
    // The limit was 50,000 while the lists were held in memory. A collection found too big under
    // a lower limit than this one is looked at again now, not in a week.
    const before = Number((db.prepare("SELECT value FROM token_meta WHERE key = 'max_tokens'").get() as { value: string } | undefined)?.value ?? 50_000);
    if (before < this.opts.maxTokens) {
      db.prepare("UPDATE token_listings SET checked_at = 0 WHERE state = 'toobig'").run();
      for (const l of this.listings.values()) if (l.state === "toobig") l.checkedAt = 0;
    }
    db.prepare("INSERT OR REPLACE INTO token_meta (key, value) VALUES ('max_tokens', ?)").run(String(this.opts.maxTokens));
    // The rows stay in the file; how many each collection has is all that is read.
    for (const r of db.prepare("SELECT address, COUNT(*) AS n FROM collection_tokens GROUP BY address").all() as { address: Address; n: number }[]) this.counts.set(r.address, r.n);
  }

  /** How many tokens a collection's list has. */
  private size(address: Address): number {
    return this.db ? this.counts.get(address) ?? 0 : this.tokens.get(address)?.size ?? 0;
  }

  // ------------------------------------------------------------------ reading (no chain)

  /** Where a collection's list stands, for a page to say so. Null when it isn't one we list. */
  listing(address: Address): { state: ListingState; tokens: number } | null {
    const l = this.listings.get(address);
    if (!l) return null;
    // A collection being read again still has yesterday's full list: that is what a page shows.
    return { state: l.listedAt !== null && l.state === "listing" ? "listed" : l.state, tokens: this.size(address) };
  }

  /** A collection's token ids, lowest first. */
  ids(address: Address): bigint[] {
    const inOrder = (ids: bigint[]) => ids.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    if (this.db) return inOrder((statement(this.db, "SELECT token_id FROM collection_tokens WHERE address = ?").all(address) as { token_id: string }[]).map((r) => BigInt(r.token_id)));
    let ids = this.sorted.get(address);
    if (!ids) {
      ids = inOrder([...(this.tokens.get(address)?.keys() ?? [])]);
      this.sorted.set(address, ids);
    }
    return ids;
  }

  token(address: Address, tokenId: bigint): TokenFact | null {
    if (!this.db) return this.tokens.get(address)?.get(tokenId) ?? null;
    const r = statement(this.db, "SELECT holder, name, image, meta_at FROM collection_tokens WHERE address = ? AND token_id = ?").get(address, tokenId.toString()) as { holder: Address; name: string | null; image: string | null; meta_at: number | null } | undefined;
    return r ? { holder: r.holder, name: r.name, image: r.image, metaAt: r.meta_at } : null;
  }

  // ------------------------------------------------------------------ what the watcher hands over

  /** An ERC-721 Transfer the watcher saw. Applied in log order, so the last one is the holder. */
  transfer(address: Address, tokenId: bigint, to: Address): void {
    const l = this.listings.get(address);
    if (!l || l.state === "unlisted" || l.state === "toobig") return;
    if (to.toLowerCase() === ZERO_ADDRESS) return this.remove(address, tokenId);
    const had = this.token(address, tokenId);
    // A contract that never said its supply (so it was listed by trying ids) can turn out to have
    // millions of tokens: its transfers say so. Past the limit it isn't one we list.
    if (!had && this.size(address) >= this.opts.maxTokens) return this.tooBig(address, this.opts.maxTokens + 1, Date.now());
    this.put(address, tokenId, { holder: to.toLowerCase() as Address, name: had?.name ?? null, image: had?.image ?? null, metaAt: had?.metaAt ?? null });
    this.seen.get(address)?.add(tokenId);
  }

  private tooBig(address: Address, tokens: number, now: number) {
    this.opts.log(`Tokens: ${address} has ${tokens > this.opts.maxTokens + 1 ? tokens : "more than " + this.opts.maxTokens} tokens, over the ${this.opts.maxTokens} we list`);
    this.setListing(address, { state: "toobig", method: null, supply: null, cursor: 0, empty: 0, listedAt: null, checkedAt: now });
    this.due.delete(address);
    this.clear(address);
  }

  /** The watcher skipped a stretch of blocks: every listed collection is read again. */
  gap(): void {
    for (const [address, l] of this.listings) if (l.state === "listed") this.due.add(address);
  }

  // ------------------------------------------------------------------ the listing work

  /** The ERC-721 contracts with a record, most records first: the collections worth listing. */
  private collections(): Address[] {
    if (this.wantedSize === this.store.identities.size) return this.wanted;
    this.wantedSize = this.store.identities.size;
    const count = new Map<Address, number>();
    for (const id of this.store.identities.values()) if (id.standard === Standard.ERC721) count.set(id.boundAddress, (count.get(id.boundAddress) ?? 0) + 1);
    this.wanted = [...count.keys()].sort((a, b) => count.get(b)! - count.get(a)! || (a < b ? -1 : 1));
    return this.wanted;
  }

  /**
   * A stretch of listing work, at most `maxCalls` RPC calls of it: the collection that most needs
   * it, then the next. Returns the calls made. Stops early when the RPC stops answering - the
   * cursor only moves past ids the chain answered for, so the next call carries on from there.
   */
  async work(maxCalls: number, now = Date.now()): Promise<number> {
    if (this.working) return 0;
    this.working = true;
    let calls = 0;
    try {
      for (const address of this.collections()) {
        while (calls < maxCalls && this.opts.canReadRpc()) {
          const used = await this.step(address, now, maxCalls - calls);
          if (used === null) break; // nothing to do for this collection
          calls += used.calls;
          if (!used.ok) return calls; // the RPC didn't answer: later
        }
        if (calls >= maxCalls || !this.opts.canReadRpc()) break;
      }
    } finally {
      this.working = false;
    }
    return calls;
  }

  /** One step for one collection. Null when it needs nothing now. */
  private async step(address: Address, now: number, room: number): Promise<{ calls: number; ok: boolean } | null> {
    let l = this.listings.get(address);
    if (l && (l.state === "unlisted" || l.state === "toobig") && now - l.checkedAt < this.opts.recheckMs) return null;
    if (l && l.state === "listed" && !this.due.has(address) && now - (l.listedAt ?? 0) < this.opts.resweepMs) return null;

    if (!l || l.state !== "listing" || l.method === null) {
      // Start (or start again): what kind of contract is it, and how many tokens does it say it has?
      const [enumerable, supply] = await this.readMany([
        { address, abi: ABI, functionName: "supportsInterface", args: [ENUMERABLE] },
        { address, abi: ABI, functionName: "totalSupply" },
      ]);
      const calls = this.multicall ? 1 : 2;
      if (enumerable === undefined || supply === undefined) return { calls, ok: false };
      const n = typeof supply === "bigint" ? supply : null;
      this.due.delete(address);
      if (n !== null && n > BigInt(this.opts.maxTokens)) {
        this.opts.log(`Tokens: ${address} says it has ${n} tokens, over the ${this.opts.maxTokens} we list`);
        this.setListing(address, { state: "toobig", method: null, supply: null, cursor: 0, empty: 0, listedAt: null, checkedAt: now });
        this.clear(address);
        return { calls, ok: true };
      }
      l = { state: "listing", method: enumerable === true && n !== null ? "enumerable" : "sequential", supply: n === null ? null : Number(n), cursor: 0, empty: 0, listedAt: l?.listedAt ?? null, checkedAt: now };
      this.setListing(address, l);
      this.seen.set(address, new Set());
      return { calls, ok: true };
    }

    const seen = this.seen.get(address) ?? this.seen.set(address, new Set()).get(address)!;
    const size = this.multicall ? this.opts.batch : Math.min(this.opts.batch, Math.max(1, room));
    let calls = 0;
    let ids: bigint[];
    if (l.method === "enumerable") {
      const count = Math.min(size, l.supply! - l.cursor);
      const at = await this.readMany(Array.from({ length: count }, (_, i) => ({ address, abi: ABI, functionName: "tokenByIndex" as const, args: [BigInt(l!.cursor + i)] })));
      calls += this.multicall ? 1 : count;
      if (at.some((v) => v === undefined)) return { calls, ok: false };
      // An index that reverts is past the end: the supply shrank while we were reading.
      ids = at.filter((v): v is bigint => typeof v === "bigint");
    } else {
      ids = Array.from({ length: size }, (_, i) => BigInt(l!.cursor + i));
    }
    const owners = await this.readMany(ids.map((id) => ({ address, abi: ABI, functionName: "ownerOf" as const, args: [id] })));
    calls += this.multicall ? (ids.length ? 1 : 0) : ids.length;
    if (owners.some((v) => v === undefined)) return { calls, ok: false };
    let found = 0;
    // One transaction for the batch and whatever finishing it removes: a write each would be a sync each.
    this.db?.exec("BEGIN");
    try {
    ids.forEach((id, i) => {
      const owner = owners[i];
      if (typeof owner !== "string" || owner.toLowerCase() === ZERO_ADDRESS) return;
      found++;
      seen.add(id);
      const had = this.token(address, id);
      const holder = owner.toLowerCase() as Address;
      if (!had || had.holder !== holder) this.put(address, id, { holder, name: had?.name ?? null, image: had?.image ?? null, metaAt: had?.metaAt ?? null });
    });
    l.cursor += l.method === "enumerable" ? Math.max(ids.length, 1) : size;
    l.empty = found === 0 ? l.empty + 1 : 0;
    l.probed = (l.probed ?? 0) + found;

    const ended = l.method === "enumerable"
      ? l.cursor >= l.supply! || ids.length === 0
      // The tokens found reach the supply; or a long run of ids held nothing; or it has gone on too long.
      : (l.supply !== null && seen.size >= l.supply) || l.empty >= this.opts.emptyBatches || l.cursor >= this.opts.maxTokens * 2;
    if (ended) this.finish(address, l, seen, now);
      this.db?.exec("COMMIT");
    } catch (e) {
      this.db?.exec("ROLLBACK");
      throw e;
    }
    return { calls, ok: true };
  }

  private finish(address: Address, l: Listing, seen: Set<bigint>, now: number) {
    this.seen.delete(address);
    // Trying ids in sequence found none, though transfers named some while it ran: the ids don't
    // count up (hashes, packed data), and the tokens that happened to move are not the list. That
    // is how the .eth registrar came to be "listed" with whatever names were transferred.
    if (seen.size === 0 || (l.method === "sequential" && (l.probed ?? 0) === 0)) {
      // Nothing where the ids were tried: they don't count up from zero, so there is no list to make.
      this.opts.log(`Tokens: ${address} can't be listed (not enumerable, and no tokens at ids 0 to ${l.cursor - 1})`);
      this.setListing(address, { ...l, state: "unlisted", listedAt: null, checkedAt: now });
      this.clear(address);
      return;
    }
    // What this listing didn't see no longer exists (burned), or never did.
    for (const id of this.ids(address).slice()) if (!seen.has(id)) this.remove(address, id);
    if (l.listedAt === null) this.opts.log(`Tokens: ${address} listed, ${seen.size} tokens (${l.method})`);
    this.setListing(address, { ...l, state: "listed", listedAt: now, checkedAt: now });
  }

  // ------------------------------------------------------------------ names and pictures

  /**
   * Queue these tokens' metadata for reading, where it hasn't been read lately. Called for the
   * tokens a page is showing: the request reads nothing and returns at once, and the page gets the
   * names and pictures on a later poll.
   */
  wantMetadata(address: Address, tokenIds: bigint[], now = Date.now()): void {
    for (const tokenId of tokenIds) {
      if (this.queue.size >= this.opts.maxQueued) break;
      const t = this.token(address, tokenId);
      if (!t || (t.metaAt !== null && now - t.metaAt < this.opts.metaStaleMs)) continue;
      this.queue.set(`${address}:${tokenId}`, { address, tokenId });
    }
    void this.readMetadata();
  }

  /** Read what is queued, a batch at a time, until the queue is empty or the RPC says stop. */
  async readMetadata(): Promise<void> {
    if (this.readingMeta) return;
    this.readingMeta = true;
    try {
      while (this.queue.size > 0 && this.opts.canReadRpc()) {
        const first = this.queue.values().next().value!;
        const batch = [...this.queue.values()].filter((q) => q.address === first.address).slice(0, this.opts.metaBatch);
        for (const q of batch) this.queue.delete(`${q.address}:${q.tokenId}`);
        const uris = await withRpcWorkload("enrichment", "token-cards", () =>
          this.readMany(batch.map((q) => ({ address: q.address, abi: ABI, functionName: "tokenURI" as const, args: [q.tokenId] }))));
        // No answer from the RPC: leave them unread. The next view of the page asks again.
        if (uris.every((u) => u === undefined)) break;
        const now = Date.now();
        const images: string[] = [];
        for (let i = 0; i < batch.length; i += this.opts.metaConcurrency) {
          await Promise.all(batch.slice(i, i + this.opts.metaConcurrency).map(async (q, k) => {
            const uri = uris[i + k];
            if (uri === undefined) return;
            const doc = typeof uri === "string" && uri ? await readJson(uri).catch(() => null) : null;
            const d = doc && typeof doc === "object" ? (doc as Record<string, unknown>) : {};
            const picture = text(d.image ?? d.image_url ?? d.imageUrl, 200_000);
            const image = picture ? toBrowserUrl(picture) : null;
            const had = this.token(q.address, q.tokenId);
            if (!had) return; // burned meanwhile
            // A document that couldn't be fetched keeps the name and picture it had.
            this.put(q.address, q.tokenId, { holder: had.holder, name: text(d.name, 80) ?? had.name, image: image ?? had.image, metaAt: now });
            if (image) images.push(image);
          }));
        }
        warmPictures(images);
      }
    } catch (e) {
      this.opts.log(`Tokens: metadata read failed, trying again when a page asks: ${firstLine(e)}`);
    } finally {
      this.readingMeta = false;
    }
  }

  // ------------------------------------------------------------------ chain reads

  /**
   * Each call's result: null where the contract answered with a revert, undefined where the RPC
   * failed to ask. One Multicall3 call where the chain has it, else a few calls at a time.
   */
  private async readMany(contracts: Call[]): Promise<unknown[]> {
    if (contracts.length === 0) return [];
    if (this.multicall) {
      try {
        const results = await this.client.multicall({ contracts: contracts as never, allowFailure: true, batchSize: 0 });
        return (results as { status: string; result?: unknown; error?: unknown }[]).map((r) => (r.status === "success" ? r.result : contractAnswered(r.error) ? null : undefined));
      } catch (e) {
        if (!contractAnswered(e)) {
          this.opts.log(`Tokens: Multicall3 batch failed (RPC), trying again later: ${firstLine(e)}`);
          return contracts.map(() => undefined);
        }
        this.multicall = false;
        this.opts.log(`Tokens: Multicall3 is not usable here, reading a few calls at a time: ${firstLine(e)}`);
      }
    }
    const out: unknown[] = [];
    for (let i = 0; i < contracts.length; i += FALLBACK_CONCURRENCY) {
      out.push(...(await Promise.all(contracts.slice(i, i + FALLBACK_CONCURRENCY).map((c) =>
        this.client.readContract(c as never).then((r) => r as unknown, (e) => (contractAnswered(e) ? null : undefined))))));
    }
    return out;
  }

  // ------------------------------------------------------------------ storage

  private of(address: Address): Map<bigint, TokenFact> {
    let m = this.tokens.get(address);
    if (!m) this.tokens.set(address, (m = new Map()));
    return m;
  }

  private put(address: Address, tokenId: bigint, t: TokenFact) {
    if (this.db) {
      // INSERT OR REPLACE doesn't say which it did, and the count has to know.
      const isNew = statement(this.db, "SELECT 1 FROM collection_tokens WHERE address = ? AND token_id = ?").get(address, tokenId.toString()) === undefined;
      statement(this.db, "INSERT OR REPLACE INTO collection_tokens (address, token_id, holder, name, image, meta_at) VALUES (?, ?, ?, ?, ?, ?)").run(address, tokenId.toString(), t.holder, t.name, t.image, t.metaAt);
      if (isNew) this.counts.set(address, (this.counts.get(address) ?? 0) + 1);
      return;
    }
    const m = this.of(address);
    if (!m.has(tokenId)) this.sorted.delete(address);
    m.set(tokenId, t);
  }

  private remove(address: Address, tokenId: bigint) {
    if (this.db) {
      const gone = Number(statement(this.db, "DELETE FROM collection_tokens WHERE address = ? AND token_id = ?").run(address, tokenId.toString()).changes) > 0;
      if (gone) this.counts.set(address, Math.max(0, (this.counts.get(address) ?? 0) - 1));
      return;
    }
    if (!this.tokens.get(address)?.delete(tokenId)) return;
    this.sorted.delete(address);
  }

  private clear(address: Address) {
    this.tokens.delete(address);
    this.counts.delete(address);
    this.sorted.delete(address);
    this.seen.delete(address);
    this.db?.prepare("DELETE FROM collection_tokens WHERE address = ?").run(address);
  }

  private setListing(address: Address, l: Listing) {
    this.listings.set(address, l);
    this.db?.prepare("INSERT OR REPLACE INTO token_listings (address, state, method, supply, listed_at, checked_at) VALUES (?, ?, ?, ?, ?, ?)").run(address, l.state, l.method, l.supply, l.listedAt, l.checkedAt);
  }
}
