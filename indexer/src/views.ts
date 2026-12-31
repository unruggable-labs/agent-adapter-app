import { withRpcPurpose, withRpcWorkload } from "./rpc-budget.js";
import type { Address, Hex, PublicClient } from "viem";
import { AdvisoryStore, type AdvisoryRead, type CardFact, type ContractFacts, type HolderFact, type TxRefFact } from "./advisories.js";
import { collectionFor, type Collection } from "./collection.js";
import { ensViewOf, type EnsRead } from "./ens.js";
import { cardKey, resolveCardDetails, sameRecord, type Card, contractAnswered } from "./images.js";
import { contractName, labelsFrom } from "./names.js";
import { shownPicture, warmPictures } from "./pictures.js";
import type { IdentityState, ProjectionStore, StoreView } from "./projection.js";
import { probeTrustBase, type TrustBase } from "./trustbase.js";
import { SINGLE_OWNER_TOKEN_STANDARDS, Standard, STANDARD_NAMES } from "./ubid.js";
import type { Dirty } from "./watch.js";

/**
 * Identity views, served from what has been indexed.
 *
 * A view has two halves. The first is what the adapter's own events say - the record, its
 * reputation, its wallet link. The store holds it and it costs nothing to read. The second is
 * what the chain says around the record and never emits through the adapter: who holds the
 * controlling token right now, the collection's name, the trust-base reading of the bound
 * contract, the token's card. Those are RPC reads, and no request and no page view makes one.
 *
 * So the second half is an advisory, read by the worker here and kept in the advisory store
 * (advisories.ts, the network's SQLite file), which a request reads. A view with no advisory yet
 * reports those facts as unknown (null). The worker reads, in order: records the collection
 * watcher (watch.ts) says changed - a transfer, an upgrade, a metadata update; records never read,
 * newest first (the explorer's first page is the newest); then the stalest, once a day, as the
 * backstop for contracts that change without an event. An opened profile may queue a due card
 * in a bounded priority lane; the request itself still reads only stored data.
 *
 * The worker reads in batches. The holder reads - one `ownerOf` per identity, the bulk of the
 * work - go through the chain's Multicall3 when it has one, so a batch of a hundred identities
 * is one RPC call, not a hundred. The per-contract facts (trust base, name, collection document)
 * are kept per address, so a batch bound to the same collection reads them once, and only when
 * they are missing, marked or a day old. A card is read when it is missing, marked, a day old,
 * or its record's agent URI changed.
 */

export interface Advisory {
  currentControllerHolder: Address | null;
  currentlyOwnerless: boolean | null;
  trustBase: TrustBase | null;
  contractName: string | null;
  /** The bound contract's contractURI document, when it has one. */
  collection: Collection | null;
  /** When the chain was read. */
  at: number;
}

export interface ViewWorkerOptions {
  eventOnly: boolean;
  canReadRpc: () => boolean;
  /**
   * How many RPC requests this worker may still make this minute. A batch is sized to it: one
   * started with less than it needs gets part-way, is refused the rest, and has spent requests
   * on cards it can't finish. Infinity where nothing is counted.
   */
  rpcRoom: () => number;
  /** Told each time the worker's loop turns, whether or not there was anything to read: that it is alive. */
  ticked: () => void;
  /** Batches in flight at once. */
  concurrency: number;
  /** Identities per batch: one Multicall3 call for the holders. */
  batch: number;
  /** Pause after each batch, so the worker shares the RPC with the ingester. */
  gapMs: number;
  /** Anything older than this is read again when nothing marked or unread is waiting: the backstop. */
  staleMs: number;
  /** A card or collection document that wasn't there is looked for again after this. */
  missStaleMs: number;
  /** Referenced transactions checked per tick. */
  txRefBatch: number;
  /** After the RPC fails a read (rate limit, timeout), wait this long before trying that record again. */
  retryMs: number;
  /** Whether the worker may work at all, chain allowance or none: false where it is switched off or the chain is stopped. */
  canFetch: () => boolean;
  tickMs: number;
  /**
   * Event-only mode: out-of-date cards read again per hour when the worker has nothing else to do,
   * newest first, one at a time. 0 is off - then only a view of the profile reads one again.
   */
  backfillPerHour: number;
  log: (line: string) => void;
}

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";
const ZERO32 = `0x${"00".repeat(32)}`;
const OWNER_OF_ABI = [{ type: "function", name: "ownerOf", stateMutability: "view", inputs: [{ type: "uint256" }], outputs: [{ type: "address" }] }] as const;
const OWNER_ABI = [{ type: "function", name: "owner", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] }] as const;
const REGISTRY_ABI = [{ type: "function", name: "identityRegistry", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] }] as const;
type ContractCall = { address: Address; abi: typeof OWNER_OF_ABI | typeof OWNER_ABI; functionName: "ownerOf" | "owner"; args?: readonly [bigint] };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** One-call-each reads in flight at once, where there is no Multicall3: a metered RPC counts requests per second. */
const FALLBACK_CONCURRENCY = 5;
/** What a batch of full reads can cost: its holders (one call), a new contract's facts, and for each record a token URI and a registry URI. */
const CALLS_PER_BATCH = 4;
const CALLS_PER_RECORD = 2;
/** How many fetch-only retries ride in a batch: enough to clear thousands in minutes, few enough not to lean on one project's server. */
const FETCH_ONLY_BATCH = 10;
/** Holders in one Multicall3 call on the holder-only lane: one request, whatever the batch of full reads is. */
const HOLDERS_PER_CALL = 100;
/** And for the records a full call didn't answer for. */
const HEAVY_PER_CALL = 10;

const firstLine = (e: unknown) => (e instanceof Error ? e.message.split("\n")[0] : String(e));

/**
 * What a page says about an identity, put together from what is stored: the identity, what the
 * worker has read around it (its holder, its contract, its card), and its reputation. Reading
 * only - no chain, no worker - over a registry and advisories held in memory or read from the
 * chain's file, so the process that indexes and a process that only answers requests build the
 * same view from the same code.
 */
export class ViewReader {
  constructor(
    protected readonly store: StoreView,
    readonly advisories: AdvisoryRead,
  ) {}

  /** What is known of ENS names as controllers (ens.ts), on the chain that has them: set by whoever holds it. */
  ens?: EnsRead;

  /** Where a request to read a card again goes when this isn't the worker: set by whoever can reach it. */
  cardRequested: ((id: IdentityState) => void) | null = null;
  /** Ask for an identity's card to be read again. A request reads nothing itself; the worker does. */
  requestCardRefresh(id: IdentityState): void {
    if (this.cardOutdated(id)) this.cardRequested?.(id);
  }

  /** Who holds the controller right now, as far as the worker has read. ACCOUNT needs no read: the address is its own holder. */
  holder(id: IdentityState): Address | null {
    return this.advisories.holder(id.ubid)?.holder ?? (id.standard === Standard.ACCOUNT ? id.boundAddress : null);
  }

  /** What the worker has read about this identity's chain facts, or null before it gets there. */
  advisoryOf(ubid: Hex): Advisory | null {
    const id = this.store.identity(ubid);
    const h = this.advisories.holder(ubid);
    const c = id ? this.advisories.contract(id.boundAddress) : null;
    if (!h && !c) return null;
    return {
      currentControllerHolder: h?.holder ?? null,
      currentlyOwnerless: h?.ownerless ?? null,
      trustBase: c?.trustBase ?? null,
      contractName: c?.name ?? null,
      collection: c?.collection ?? null,
      at: Math.min(h?.at ?? Infinity, c?.at ?? Infinity),
    };
  }

  /**
   * No card yet, or one an earlier version of the reader stored (images.ts CARD_VERSION). It is
   * shown as it is. Nothing sweeps these: a view of the profile queues one read, and the slow
   * backfill takes the rest where it is switched on.
   */
  protected cardOutdated(id: IdentityState): boolean {
    return this.advisories.keyOfCard(id.ubid) !== cardKey(id);
  }

  /**
   * Where the record's card stands, for the page to say so: `current`; `updating` - out of date and
   * queued or being read now; `waiting` - out of date and not being read (nobody asked, the queue
   * is full, or the RPC allowance is spent).
   */
  protected cardStatus(id: IdentityState): "current" | "updating" | "waiting" {
    return this.cardOutdated(id) ? "waiting" : "current";
  }

  /** The stored card for a record, stale or not. */
  protected cardOf(id: IdentityState): Card | null {
    return this.advisories.card(id.ubid)?.card ?? null;
  }

  /**
   * What the ERC-8004 registry holds for the record's live agent, apart from the record's own
   * fields. The URI is the newest AgentURISet, or - `register(..., agentURI)` hands the URI to the
   * registry without the adapter emitting it - the registry's own answer as the worker last read
   * it. The wallet is the newest AgentWalletSet, the metadata every MetadataSet's latest value, and
   * `registeredBy` the account the AgentBound names. Null where there is no agent.
   */
  protected registryOf(id: IdentityState): { agentURI: string | null; agentWallet: Address | null; metadata: Map<string, Hex>; registeredBy: Address | null } | null {
    const live = id.agentIds.at(-1);
    if (live === undefined) return null;
    const agent = this.store.agent(live);
    return {
      agentURI: agent?.agentURI ?? this.advisories.card(id.ubid)?.sources?.agentUri ?? null,
      agentWallet: agent?.agentWallet ?? null,
      metadata: agent?.metadata ?? new Map(),
      registeredBy: agent?.registeredBy ?? null,
    };
  }

  /** Whether a referenced transaction was found on this chain: null until the worker has checked. */
  txRef(hash: Hex): "found" | "missing" | null {
    const r = this.advisories.txRef(hash);
    return r ? (r.found ? "found" : "missing") : null;
  }

  /** The cheap part of a view - labels, holder, card - for listing and searching without folding the reputation. */
  summary(id: IdentityState) {
    const c = this.advisories.contract(id.boundAddress);
    const card = this.cardOf(id);
    return { ...labelsFrom(c?.name ?? null, id, card?.agentName, card?.source === "token" ? card.name : null), holder: this.holder(id), card };
  }

  /** What a record is called in a list, as the app shows it: the agent's name, else the token's label. */
  listName(id: IdentityState): string {
    const s = this.summary(id);
    return s.agentName ?? s.subjectLabel ?? "";
  }

  /** What a text search matches an identity on: its names, lowercased (queries.ts matchesText, readmodel.ts). */
  searchText(id: IdentityState): string {
    const s = this.summary(id);
    return [s.agentName, s.contractName, s.subjectLabel, s.card?.name].filter(Boolean).join(" ").toLowerCase();
  }

  /** The view, now, from what is stored. Never reads the chain. */
  view(id: IdentityState) {
    const h = this.advisories.holder(id.ubid);
    const c = this.advisories.contract(id.boundAddress);
    const card = this.cardOf(id);
    return {
      ...id,
      /** The live ERC-8004 agent: the newest registration. Earlier ones are superseded (SPEC §1 J-2). */
      agentId: id.agentIds.at(-1) ?? null,
      supersededAgentIds: id.agentIds.slice(0, -1),
      registry: this.registryOf(id),
      ...labelsFrom(c?.name ?? null, id, card?.agentName, card?.source === "token" ? card.name : null),
      // The token's own picture; the collection's where the token has none (yet). Our copy of
      // it once the worker has saved one (pictures.ts).
      image: shownPicture(card?.image ?? c?.collection?.image ?? null),
      // The card's picture is our copy too: a long inline one would otherwise ride in every list row.
      card: card?.image ? { ...card, image: shownPicture(card.image)! } : card,
      cardStatus: this.cardStatus(id),
      collection: c?.collection ? { ...c.collection, image: shownPicture(c.collection.image) } : null,
      standardName: STANDARD_NAMES[id.standard],
      currentControllerHolder: this.holder(id),
      reputation: this.store.reputation(id.ubid),
      trustBase: c?.trustBase ?? null,
      flags: {
        currentlyOwnerless: h?.ownerless ?? null,
        collectionAuthoredAfterOwner: id.collectionAuthoredAfterOwner,
        lastEventCollectionAuthored: id.lastEventCollectionAuthored,
        walletUnverified:
          id.agentWallet !== null && this.store.resolveWallet(id.agentWallet)?.designation?.ubid !== id.ubid,
      },
      /** Bound to an ENS name's token: the name, and whether anyone still controls that token (ens.ts). Null otherwise. */
      ens: ensViewOf(this.ens, id.boundAddress, id.tokenId),
      /** When the holder was read; null until the worker reaches this identity. */
      advisoryAt: h?.at ?? null,
      /** Registered by the adapter's implementation before v0.0.17, which emitted no UBID: this one
       *  is derived from the binding, as every UBID is (ProjectionStore.upgradeBlock). */
      legacy: this.store.isLegacy(id.created),
    };
  }
}

export class ViewCache extends ViewReader {
  declare readonly advisories: AdvisoryStore;
  protected declare readonly store: ProjectionStore;
  /** What the collection watcher marked and the worker hasn't read yet: the advisory store's own
   *  sets, kept in the file, so a restart picks up where this process stopped. */
  private dirty: Dirty;
  /** The registry newest first, rebuilt when it grows - the order unread identities are taken in. */
  private newest: IdentityState[] = [];
  private inflight = new Set<Hex>();
  private inflightBatches = 0;
  /** One bounded foreground lane so an opened older profile needn't wait for a full rebuild. */
  private requestedCards = new Set<Hex>();
  private requestedCardBusy = false;
  private checkingRefs = false;
  /** Records whose last read the RPC failed, and when to try again. Not stored: a restart tries at once. */
  private retryAt = new Map<Hex, number>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private firstPassDone = false;
  private initialKeys = new Map<Hex, string>();
  private readonly startedAt = Date.now();
  readonly opts: ViewWorkerOptions;

  constructor(
    store: ProjectionStore,
    private readonly client: PublicClient,
    opts: Partial<ViewWorkerOptions> = {},
    advisories?: AdvisoryStore,
  ) {
    super(store, advisories ?? new AdvisoryStore());
    this.opts = { eventOnly: false, canReadRpc: () => true, canFetch: () => true, rpcRoom: () => Infinity, ticked: () => {}, concurrency: 2, batch: 100, gapMs: 250, staleMs: 24 * 60 * 60_000, missStaleMs: 6 * 60 * 60_000, txRefBatch: 20, retryMs: 2 * 60_000, tickMs: 1000, backfillPerHour: 0, log: () => {}, ...opts };
    this.dirty = this.advisories.dirty;
    if (this.opts.eventOnly) this.initialKeys = new Map([...this.store.identities.values()].map((id) => [id.ubid, cardKey(id)]));
    for (const id of this.store.identities.values()) if (this.advisories.cardMeta(id.ubid)?.pending) this.pendingCards.add(id.ubid);
    this.multicall = Boolean(client.chain?.contracts?.multicall3?.address);
    if (this.opts.eventOnly) {
      // Once, over everything: which identities have a card that was never a reading, which have
      // no holder, which are bound to a contract that is waiting. After this the worker is told
      // what changes (`heard`) and never walks the registry again.
      const held = this.advisories.heldUbids();
      for (const id of this.store.identities.values()) {
        if (this.cardIncomplete(id)) this.incomplete.add(id.ubid);
        if (!held.has(id.ubid)) this.unheld.add(id.ubid);
        if (this.dirty.contracts.has(id.boundAddress)) this.waitingOn(id.boundAddress).add(id.ubid);
      }
      this.store.onTouched((ubid) => this.heard(ubid));
    }
  }

  /**
   * Event-only mode: the identities that might be worth a read, so a pass looks at these and not
   * at every identity there is. It is everything that can make one eligible (`eventEligible`): a
   * mark, a card key that changed since this process started, a card that was never a reading, a
   * registration file still to fetch, a contract of its that is marked. Each is added the moment
   * it becomes so - an event, the watcher's mark, a read that failed - and a pass drops the ones
   * that turn out not to be eligible any more.
   */
  private keyChanged = new Set<Hex>();
  private incomplete = new Set<Hex>();
  /** For each marked contract, the identities bound to it. */
  private byMarkedContract = new Map<Address, Set<Hex>>();
  private waitingOn(address: Address): Set<Hex> {
    let s = this.byMarkedContract.get(address);
    if (!s) this.byMarkedContract.set(address, (s = new Set()));
    return s;
  }

  /** An event touched this UBID (the store says so as it applies it). */
  /**
   * Where the registry says a minted agent's registration file is, as its own event told us
   * (AgentURISet); null where the record's own claim names a file, or no event has said.
   * It is newer than any address stored with the card: a project that moves its files says so
   * with this event, and the stored one then points at a host that may be gone.
   */
  private toldAgentUri(id: IdentityState): string | null {
    if (id.agentURI !== null) return null;
    const live = id.agentIds.at(-1);
    return (live === undefined ? null : this.store.agent(live)?.agentURI) || null;
  }
  /** Records whose registry said its file moved since the card was read: read again now, not when the card goes stale. */
  private movedUri = new Set<Hex>();

  private heard(ubid: Hex): void {
    const id = this.store.identities.get(ubid);
    if (!id) return;
    const told = this.toldAgentUri(id);
    if (told !== null) {
      const had = this.advisories.card(ubid);
      if (had && had.sources?.agentUri !== told) this.movedUri.add(ubid);
    }
    if (this.initialKeys.get(ubid) !== cardKey(id)) this.keyChanged.add(ubid);
    if (!this.advisories.holder(ubid)) this.unheld.add(ubid);
    if (this.dirty.contracts.has(id.boundAddress)) this.waitingOn(id.boundAddress).add(ubid);
  }

  /** The candidates, newest first: the order unread identities are taken in. */
  private candidates(): IdentityState[] {
    const pool = new Set<Hex>([...this.keyChanged, ...this.incomplete, ...this.movedUri]);
    // A pending card is a candidate when its wait is up, not before: there can be thousands of
    // them (registration files that aren't there), each due once in hours.
    const now = Date.now();
    for (const ubid of this.pendingCards) {
      const m = this.advisories.cardMeta(ubid);
      if (!m || now - m.at >= (m.wait ?? this.opts.missStaleMs)) pool.add(ubid);
    }
    for (const [address, ubids] of this.byMarkedContract) {
      if (!this.dirty.contracts.has(address)) this.byMarkedContract.delete(address);
      else for (const u of ubids) pool.add(u);
    }
    const out: IdentityState[] = [];
    for (const ubid of pool) {
      const id = this.store.identities.get(ubid);
      if (id && this.eventEligible(id)) out.push(id);
      else {
        // Not (or no longer) eligible by these: a pending card is dropped where it is settled, not here.
        this.keyChanged.delete(ubid);
        this.incomplete.delete(ubid);
      }
    }
    return out.sort((a, b) => (a.created.blockNumber === b.created.blockNumber ? b.created.logIndex - a.created.logIndex : a.created.blockNumber > b.created.blockNumber ? -1 : 1));
  }

  /** Whether holder reads go through Multicall3. Off where the chain has none, or once it failed. */
  private multicall: boolean;

  /** The ERC-8004 registry the adapter mints on, read from the adapter once it answers; null once it has said it has none. */
  private registryAddress: Address | null | undefined = undefined;
  /** Cards stored pending (the registration file couldn't be fetched), with the wait before the next try. */
  private pendingCards = new Set<Hex>();
  /** The URI lookups a card got answers to before the RPC stopped answering, by the record they were for. Not stored: a restart asks again. */
  private halfRead = new Map<Hex, { key: string; sources: { tokenUri?: string | null; agentUri?: string | null } }>();

  /**
   * How long to wait before trying a registration file again, for a card about to be stored as
   * pending: twice the last wait, up to `missStaleMs`. A first failure starts at `retryMs`. A
   * card already pending with no wait stored (an earlier build's) has been failing for a while.
   */
  private nextWait(ubid: Hex): number {
    const had = this.advisories.cardMeta(ubid);
    const last = had?.pending ? had.wait ?? this.opts.missStaleMs : this.opts.retryMs / 2;
    return Math.min(this.opts.missStaleMs, last * 2);
  }
  /** The registry address; null when the adapter answered that it has none; undefined when the RPC didn't answer. */
  private async registry(): Promise<Address | null | undefined> {
    if (this.registryAddress !== undefined) return this.registryAddress;
    try {
      const a = await withRpcPurpose("registry-address", () => this.client.readContract({ address: this.store.adapter, abi: REGISTRY_ABI, functionName: "identityRegistry" })) as Address;
      this.registryAddress = a && a !== ZERO_ADDRESS ? a : null;
    } catch (e) {
      // An adapter without one answers with a revert: no registry. Anything else is the RPC not
      // answering - the cards that need it stay incomplete and the next batch asks again.
      if (contractAnswered(e)) this.registryAddress = null;
    }
    return this.registryAddress;
  }

  /** Start the worker. The tick only matters when the queue has drained: a finished read pumps the next. */
  start() {
    if (this.timer) return;
    // The pictures of what was read before this process started: any without a copy yet get one.
    // Collections first (few, and on the home page), then the newest records, as the lists show them.
    const ids = [...this.store.identities.values()].reverse();
    const advisories = this.advisories;
    // One at a time, not a list of them all: a picture can be a megabyte inline, and most already have their copy.
    warmPictures((function* () {
      yield* new Set(ids.map((id) => advisories.contract(id.boundAddress)?.collection?.image));
      for (const id of ids) yield advisories.cardImage(id.ubid);
    })());
    this.timer = setInterval(() => this.pump(), this.opts.tickMs);
    this.timer.unref?.();
    if (!this.opts.eventOnly) this.initialKeys = new Map([...this.store.identities.values()].map((id) => [id.ubid, cardKey(id)]));
    this.pump();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** The collection watcher saw these change: read them ahead of everything else. */
  mark(d: Dirty) {
    this.advisories.markAll(d);
    // A marked contract makes every identity bound to it a candidate: found once, here, not on every pass.
    if (this.opts.eventOnly) for (const address of d.contracts) if (!this.byMarkedContract.has(address)) {
      const waiting = this.waitingOn(address);
      for (const id of this.store.identitiesBoundTo(address)) waiting.add(id.ubid);
    }
    if (this.timer) this.pump();
  }

  /** As the reader's, and `updating` while this worker has the card queued or in hand. */
  protected override cardStatus(id: IdentityState): "current" | "updating" | "waiting" {
    if (!this.cardOutdated(id)) return "current";
    return this.timer !== null && this.opts.canReadRpc() && (this.requestedCards.has(id.ubid) || this.inflight.has(id.ubid)) ? "updating" : "waiting";
  }

  /** Enqueue only; API requests still perform no RPC or metadata reads. */
  override requestCardRefresh(id: IdentityState): void {
    if (this.requestable(id) && this.requestedCards.size < 100 && !this.inflight.has(id.ubid) && this.cardDue(id, Date.now())) this.requestedCards.add(id.ubid);
  }

  /** Event-only mode reads a viewed record's card where an event would have, where only the
   *  document needs fetching again, or where the card is out of date. */
  private requestable(id: IdentityState): boolean {
    return !this.opts.eventOnly || this.eventEligible(id) || this.httpRefreshEligible(id) || this.cardOutdated(id);
  }

  views() {
    return [...this.store.identities.values()].map((id) => this.view(id));
  }

  /** How many identities have a holder reading - for logs and tests. */
  get read(): number {
    return this.advisories.holderCount;
  }

  /** Read the chain for one identity now, everything about it, for callers that must not wait on the worker. */
  async refresh(id: IdentityState): Promise<Advisory> {
    await this.refreshMany([id], true);
    return this.advisoryOf(id.ubid)!;
  }

  /**
   * Read the chain for a batch of identities: the worker's unit of work. The holders always (one
   * Multicall3 call); the contract facts and cards only where missing, marked or stale - or all of
   * it with `everything`.
   */
  async refreshMany(ids: IdentityState[], everything = false, priority = false): Promise<void> {
    return withRpcWorkload("enrichment", "profile", () => this.refreshManyInner(ids, everything, priority));
  }

  private async refreshManyInner(ids: IdentityState[], everything: boolean, priority: boolean): Promise<void> {
    const now = Date.now();
    const eventIds = ids.filter((id) => everything || !this.opts.eventOnly || this.eventEligible(id));
    const holderIds = eventIds.filter((id) => everything || this.holderDue(id, now));
    const holders = await withRpcPurpose("ownership", () => this.holders(holderIds));

    const contracts = new Map<Address, ContractFacts>();
    for (const address of new Set(eventIds.map((i) => i.boundAddress))) {
      if (!everything && !this.contractDue(address, now)) continue;
      const [trustBase, name, collection] = await Promise.all([
        withRpcPurpose("contract-facts", () => probeTrustBase(this.client, address)).catch(() => null),
        withRpcPurpose("contract-name", () => contractName(this.client, address)),
        withRpcPurpose("collection-uri", () => collectionFor(this.client, address)).catch(() => null),
      ]);
      // As with cards: a collection document we couldn't reach this time keeps the one we had.
      const had = this.advisories.contract(address);
      contracts.set(address, { trustBase, name: name ?? had?.name ?? null, collection: collection ?? had?.collection ?? null, at: Date.now() });
    }

    const cards = new Map<Hex, CardFact>();
    /** Cards whose token or registry URI the RPC never answered: no reading, tried again after the backoff. */
    const deferred: Hex[] = [];
    const cardIds = ids.filter((id) => everything || this.cardDue(id, now));
    const sourcesOf = (id: IdentityState) => {
      const had = this.advisories.card(id.ubid);
      // An earlier version's card of the same record: its URIs still hold, so only the document is fetched.
      const stored = !everything && !this.dirty.cards.has(id.ubid) && had && sameRecord(had.key, id) ? had.sources : undefined;
      // And what the last try got before the RPC stopped answering: asked once, not again.
      const half = this.halfRead.get(id.ubid);
      const kept = half && half.key === cardKey(id) ? { ...half.sources, ...stored } : stored;
      // The registry's own event names the file: that is where it is, whatever was stored, and no chain read is spent asking.
      const told = this.toldAgentUri(id);
      return told !== null ? { ...kept, agentUri: told } : kept;
    };
    const registry = cardIds.some((id) => id.agentURI === null && id.agentIds.length > 0 && !(sourcesOf(id) && "agentUri" in sourcesOf(id)!)) ? await this.registry() : null;
    const now2 = Date.now();
    await Promise.all(
      cardIds
        .map(async (id) => {
          // Nothing found is often nothing reachable (a gateway down, a server out): the card we
          // had stays. HTTP retries can reuse the persisted metadata URIs.
          const had = this.advisories.card(id.ubid);
          const details = await resolveCardDetails(this.client, id, registry, priority, sourcesOf(id));
          if (!details.complete) {
            deferred.push(id.ubid);
            // The lookups that were answered are kept for the retry, so it asks only for the one that wasn't.
            if (Object.keys(details.sources).length) {
              if (this.halfRead.size >= 5_000) this.halfRead.clear();
              this.halfRead.set(id.ubid, { key: cardKey(id), sources: details.sources });
            }
            return;
          }
          this.halfRead.delete(id.ubid);
          const resolved = details.card;
          const legacyKey = `2:${id.boundAddress}:${id.tokenId}:${id.standard}:${id.agentURI ?? ""}`;
          const previous = had && (sameRecord(had.key, id) || had.key === legacyKey) ? had.card : null;
          const card = resolved?.agentMetadataPending && previous
            ? { ...resolved, agentName: previous.agentName ?? null, ...(previous.services ? { services: previous.services } : {}), ...(previous.active !== undefined ? { active: previous.active } : {}), ...(previous.x402Support !== undefined ? { x402Support: previous.x402Support } : {}), description: resolved.description ?? previous.description, image: resolved.image ?? previous.image }
            : resolved ?? previous;
          cards.set(id.ubid, { key: cardKey(id), card, sources: details.sources, at: Date.now(), ...(card?.agentMetadataPending ? { wait: this.nextWait(id.ubid) } : {}) });
        }),
    );

    this.advisories.write({ holders, contracts, cards });
    // Our own copy of each picture just read, saved in the background (pictures.ts).
    warmPictures([...[...cards.values()].map((f) => f.card?.image), ...[...contracts.values()].map((f) => f.collection?.image)]);
    for (const id of holderIds) {
      // A holder the RPC failed to read keeps its mark and its old reading, and is tried again later.
      if (holders.has(id.ubid)) {
        this.dirty.holders.delete(id.ubid);
        this.retryAt.delete(id.ubid);
      } else {
        this.dirty.holders.add(id.ubid);
        this.retryAt.set(id.ubid, Date.now() + this.opts.retryMs);
      }
    }
    for (const [ubid, fact] of cards) {
      this.dirty.cards.delete(ubid);
      const id = this.store.identities.get(ubid);
      if (id) this.initialKeys.set(ubid, cardKey(id));
      if (fact.card?.agentMetadataPending) {
        // The registration file wasn't there (yet): try the fetch again soon, then less and less
        // often - minutes, not the day a settled card waits. The URIs are kept, so no RPC is spent.
        // The wait is stored with the card (nextWait), so a restart carries on from it.
        this.pendingCards.add(ubid);
        this.retryAt.set(ubid, now2 + (fact.wait ?? this.opts.retryMs));
      } else {
        this.pendingCards.delete(ubid);
      }
      this.movedUri.delete(ubid);
    }
    for (const ubid of deferred) {
      this.dirty.cards.add(ubid);
      this.retryAt.set(ubid, Date.now() + this.opts.retryMs);
    }
    if (deferred.length) this.opts.log(`Cards: ${deferred.length} token URI reads the RPC didn't answer (budget or outage), trying again in ${Math.round(this.opts.retryMs / 1000)}s`);
    for (const a of contracts.keys()) this.dirty.contracts.delete(a);
  }

  private holderDue(id: IdentityState, now: number): boolean {
    const had = this.advisories.holder(id.ubid);
    return !had || this.dirty.holders.has(id.ubid) || this.dirty.contracts.has(id.boundAddress) || (!this.opts.eventOnly && now - had.at >= this.opts.staleMs);
  }

  private contractDue(address: Address, now: number): boolean {
    const c = this.advisories.contract(address);
    if (!c || this.dirty.contracts.has(address)) return true;
    if (this.opts.eventOnly) return false;
    // Every contract has a trust-base reading, an EOA included, so none means the RPC failed the probe.
    if (c.trustBase === null) return now - c.at > this.opts.retryMs;
    const missing = c.name === null && c.collection === null;
    return now - c.at > (missing ? this.opts.missStaleMs : this.opts.staleMs);
  }

  /** A card stored by an earlier build after the RPC never answered the token URI: not a reading. */
  private cardIncomplete(id: IdentityState): boolean {
    const c = this.advisories.cardMeta(id.ubid);
    return !!c && c.hasSources && !c.tokenUri;
  }

  // Asked of every identity on every pass, so from what is kept in memory about each card (CardMeta), never the card.
  private cardDue(id: IdentityState, now: number): boolean {
    const c = this.advisories.cardMeta(id.ubid);
    if (!c || c.key !== cardKey(id) || this.dirty.cards.has(id.ubid) || this.cardIncomplete(id) || this.movedUri.has(id.ubid)) return true;
    // A pending card with no wait stored is an earlier build's: it has been pending for who knows how long, so it gets the longest.
    if (c.pending) return now - c.at >= (c.wait ?? this.opts.missStaleMs);
    return now - c.at > (c.hasCard ? this.opts.staleMs : this.opts.missStaleMs);
  }

  /**
   * Who controls each identity right now. `holder` is the address that passes the adapter's
   * control check today. It is only expressible where control is a single address: the
   * single-owner token standards, ACCOUNT, and CONTRACT_OWNABLE. Balance standards and
   * CONTRACT_ADMIN have no one holder, and delegate.xyz delegates pass without appearing here -
   * so null is "not expressible", never "nobody".
   */
  private async holders(ids: IdentityState[]): Promise<Map<Hex, HolderFact>> {
    const out = new Map<Hex, HolderFact>();
    const at = Date.now();
    const calls: { id: IdentityState; contract: ContractCall; token: boolean }[] = [];
    for (const id of ids) {
      if (SINGLE_OWNER_TOKEN_STANDARDS.has(id.standard)) {
        calls.push({ id, token: true, contract: { address: id.boundAddress, abi: OWNER_OF_ABI, functionName: "ownerOf", args: [id.tokenId] } });
      } else if (id.standard === Standard.ACCOUNT) {
        out.set(id.ubid, { holder: id.boundAddress, ownerless: null, at });
      } else if (id.standard === Standard.CONTRACT_OWNABLE) {
        calls.push({ id, token: false, contract: { address: id.boundAddress, abi: OWNER_ABI, functionName: "owner" } });
      } else {
        out.set(id.ubid, { holder: null, ownerless: null, at });
      }
    }
    const results = await this.readMany(calls.map((c) => c.contract));
    let unread = 0;
    calls.forEach(({ id, token }, i) => {
      const owner = results[i];
      if (owner === undefined) {
        unread++; // the RPC didn't answer: no reading, rather than a wrong one
        return;
      }
      const holder = owner && owner !== ZERO_ADDRESS ? (owner.toLowerCase() as Address) : null;
      // A token whose ownerOf reverts or answers zero has no one holding it: burned or never minted.
      out.set(id.ubid, { holder, ownerless: token ? holder === null : null, at });
    });
    if (unread > 0) this.opts.log(`Holders: the RPC failed ${unread} of ${calls.length} reads; trying them again in ${Math.round(this.opts.retryMs / 1000)}s`);
    return out;
  }

  /**
   * The calls' address results: null where the contract answered with a revert (no holder),
   * undefined where the RPC failed to ask. One Multicall3 call where the chain has it, else a few
   * calls at a time. Multicall3 is given up only when the contract itself fails - a rate-limited
   * batch is retried later as a batch, not turned into a hundred single calls.
   */
  private async readMany(contracts: ContractCall[]): Promise<(Address | null | undefined)[]> {
    if (contracts.length === 0) return [];
    if (this.multicall) {
      try {
        const results = await this.client.multicall({ contracts, allowFailure: true, batchSize: 0 });
        // A batch may include failures to encode or decode a call as well as contract reverts.
        // Only a contract answer establishes that there is no holder; retry unknown failures.
        return results.map((r) => (r.status === "success" ? (r.result as Address) : contractAnswered(r.error) ? null : undefined));
      } catch (e) {
        if (!contractAnswered(e)) {
          this.opts.log(`Multicall3 batch failed (RPC), trying again later: ${firstLine(e)}`);
          return contracts.map(() => undefined);
        }
        // Not deployed after all: fall back for good rather than retry it every batch.
        this.multicall = false;
        this.opts.log(`Multicall3 is not usable here, reading a few calls at a time: ${firstLine(e)}`);
      }
    }
    const out: (Address | null | undefined)[] = [];
    for (let i = 0; i < contracts.length; i += FALLBACK_CONCURRENCY) {
      const part = await Promise.all(
        contracts.slice(i, i + FALLBACK_CONCURRENCY).map((c) =>
          this.client.readContract(c).then((r) => r as Address, (e) => (contractAnswered(e) ? null : undefined)),
        ),
      );
      out.push(...part);
    }
    return out;
  }

  private httpRefreshEligible(id: IdentityState): boolean {
    const had = this.advisories.cardMeta(id.ubid);
    return had?.key === cardKey(id) && had.hasSources && had.tokenUri && had.agentUri;
  }

  /** Event-only mode never bootstraps or sweeps the old registry after a restart. */
  private eventEligible(id: IdentityState): boolean {
    return this.dirty.holders.has(id.ubid) || this.dirty.cards.has(id.ubid) || this.dirty.contracts.has(id.boundAddress)
      || this.initialKeys.get(id.ubid) !== cardKey(id) || this.cardIncomplete(id) || this.pendingCards.has(id.ubid) || this.movedUri.has(id.ubid);
  }

  /** The next batch worth a read, possibly empty: marked first, then never-read newest first, then the stale. */
  private nextBatch(): IdentityState[] {
    const out = this.chainBatch();
    // Topped up with the fetch-only retries: they spend none of the allowance the batch was sized by.
    if (out.length < FETCH_ONLY_BATCH) {
      const taken = new Set(out.map((id) => id.ubid));
      for (const id of this.fetchOnly(Date.now())) {
        if (taken.has(id.ubid)) continue;
        out.push(id);
        if (out.length >= FETCH_ONLY_BATCH) break;
      }
    }
    return out;
  }

  /**
   * Pending cards whose wait is up and whose retry is a fetch and nothing else: the addresses are
   * stored, and the holder and the contract's facts aren't due. These don't wait for the chain
   * allowance - sized by it, ten thousand files that moved host were retried a handful a minute,
   * which is days. Oldest reading first.
   */
  private fetchOnly(now: number): IdentityState[] {
    const due: { id: IdentityState; at: number }[] = [];
    for (const ubid of this.pendingCards) {
      const m = this.advisories.cardMeta(ubid);
      if (!m || now - m.at < (m.wait ?? this.opts.missStaleMs) || this.inflight.has(ubid) || this.backingOff(ubid, now)) continue;
      const id = this.store.identities.get(ubid);
      if (!id) continue;
      // Both addresses in hand (the registry's from its event will do), for this record as it is now.
      const known = sameRecord(m.key, id) && m.hasSources && m.tokenUri && (m.agentUri || this.toldAgentUri(id) !== null);
      if (!known || this.holderDue(id, now) || this.dirty.cards.has(ubid) || this.contractDue(id.boundAddress, now)) continue;
      due.push({ id, at: m.at });
    }
    return due.sort((a, b) => a.at - b.at).slice(0, FETCH_ONLY_BATCH).map((d) => d.id);
  }

  /** The batch that reads the chain, sized by what the minute's allowance still covers. */
  private chainBatch(): IdentityState[] {
    const now = Date.now();
    // Event-only mode looks at the candidates; the other mode sweeps, so it walks them all, newest first.
    if (!this.opts.eventOnly) this.newestFirst();
    const out: IdentityState[] = [];
    const taken = new Set<Hex>();
    // As many as the minute's allowance still covers, and none if it doesn't cover one: the rest wait for the next minute.
    const most = Math.min(this.opts.batch, Math.floor((this.opts.rpcRoom() - CALLS_PER_BATCH) / CALLS_PER_RECORD));
    if (most < 1) return out;
    const take = (id: IdentityState) => {
      out.push(id);
      taken.add(id.ubid);
      return out.length >= most;
    };
    const marked = (id: IdentityState) => this.dirty.holders.has(id.ubid) || this.dirty.cards.has(id.ubid) || this.dirty.contracts.has(id.boundAddress);
    for (const ubid of [...this.dirty.holders, ...this.dirty.cards]) {
      const id = this.store.identities.get(ubid);
      if (!id) {
        this.dirty.holders.delete(ubid);
        this.dirty.cards.delete(ubid);
        continue;
      }
      if (this.inflight.has(ubid) || taken.has(ubid) || this.backingOff(ubid, now)) continue;
      if (take(id)) return out;
    }
    const stale: { id: IdentityState; at: number }[] = [];
    for (const id of this.opts.eventOnly ? this.candidates() : this.newest) {
      if (this.inflight.has(id.ubid) || taken.has(id.ubid) || this.backingOff(id.ubid, now)) continue;
      const h = this.advisories.holder(id.ubid);
      if (!h || marked(id) || this.cardDue(id, now) || (this.contractDue(id.boundAddress, now) && !this.inflightAddress(id.boundAddress))) {
        if (take(id)) return out;
      } else if (now - h.at > this.opts.staleMs) stale.push({ id, at: h.at });
    }
    stale.sort((x, y) => x.at - y.at);
    for (const { id } of stale) if (take(id)) break;
    return out;
  }

  /**
   * Holder-only reads, a hundred to a Multicall3 call, and nothing else: no card, no contract facts.
   * Two lists feed it.
   *
   * Records with no holder reading at all (event-only mode): one was created while the request
   * allowance was spent, or its first read went unanswered, and then a restart forgot it was new.
   * "Who holds this" is the one thing a profile can't go without. Found once per change in the
   * registry's size, not on every tick.
   *
   * The one-off reconciliation (`rereadAllHolders`): every record, queued in the file, for the
   * holders that went stale when a restart lost the watcher's marks.
   *
   * Only where the chain has Multicall3: without it this is a call per record, which is the sweep
   * event-only mode exists to rule out.
   */
  private unheld = new Set<Hex>();
  private readingHolders = false;
  private rereadLeft = -1;
  /**
   * Records a call of a hundred didn't answer for. Some contracts' ownerOf is dear (it walks a
   * list), and a hundred of them in one call runs out of gas where ten don't: 57 records of one
   * Ethereum collection went unanswered every two minutes until these were asked for apart.
   */
  private heavy = new Set<Hex>();
  private readHoldersOnly() {
    if (!this.multicall || this.readingHolders) return;
    const reread = this.advisories.reread;
    if (this.unheld.size === 0 && reread.size === 0) return;
    const now = Date.now();
    const ids: IdentityState[] = [];
    const taken = new Set<Hex>();
    const take = (list: Set<Hex>, wanted: (ubid: Hex) => boolean, heavy: boolean) => {
      for (const ubid of list) {
        if (ids.length >= (heavy ? HEAVY_PER_CALL : HOLDERS_PER_CALL)) return;
        const id = this.store.identities.get(ubid);
        if (!id || !wanted(ubid)) {
          list.delete(ubid);
          this.heavy.delete(ubid);
        } else if (this.heavy.has(ubid) === heavy && !taken.has(ubid) && !this.inflight.has(ubid) && !this.backingOff(ubid, now)) {
          ids.push(id);
          taken.add(ubid);
        }
      }
    };
    // The ones a full call answered for first; then, in a call of their own, a few of the ones it didn't.
    for (const heavy of [false, true]) {
      if (ids.length) break;
      take(this.unheld, (ubid) => !this.advisories.holder(ubid), heavy);
      take(reread, () => true, heavy);
    }
    if (ids.length === 0) return;
    this.readingHolders = true;
    for (const id of ids) this.inflight.add(id.ubid);
    withRpcWorkload("enrichment", "profile", () => withRpcPurpose("ownership", () => this.holders(ids)))
      .then((holders) => {
        this.advisories.write({ holders });
        for (const id of ids) {
          if (holders.has(id.ubid)) {
            this.unheld.delete(id.ubid);
            reread.delete(id.ubid);
            this.heavy.delete(id.ubid);
          } else if (!this.heavy.has(id.ubid)) this.heavy.add(id.ubid); // not answered in a full call: next in a small one, at once
          else this.retryAt.set(id.ubid, Date.now() + this.opts.retryMs); // nor in a small one: the RPC, so later
        }
        if (this.rereadLeft > 0 && reread.size === 0) this.opts.log("Holders: every record's holder has been read again");
        this.rereadLeft = reread.size;
      })
      .catch(() => {
        for (const id of ids) this.retryAt.set(id.ubid, Date.now() + this.opts.retryMs);
      })
      .finally(() => {
        for (const id of ids) this.inflight.delete(id.ubid);
        this.readingHolders = false;
      });
  }

  /**
   * Read every record's holder again, once per `label` (a date is a good one): the reconciliation
   * for holders that went stale. Queued in the file, so it carries on across restarts, and the
   * same label asked again does nothing. Returns how many were queued.
   */
  rereadAllHolders(label: string): number {
    if (!this.multicall) {
      this.opts.log(`Holders: not reading them all again (${label}): this chain has no Multicall3, so it would be a call per record`);
      return 0;
    }
    if (!this.advisories.rereadHolders(label, this.store.identities.keys())) return 0;
    this.rereadLeft = this.advisories.reread.size;
    this.opts.log(`Holders: reading all ${this.rereadLeft} again (${label}), a hundred to a call`);
    return this.rereadLeft;
  }

  /** Every identity, newest first: for the mode that sweeps, and the slow backfill. Made again when the registry has grown. */
  private newestFirst(): IdentityState[] {
    if (this.newest.length !== this.store.identities.size) this.newest = [...this.store.identities.values()].reverse();
    return this.newest;
  }

  private backingOff(ubid: Hex, now: number): boolean {
    return (this.retryAt.get(ubid) ?? 0) > now;
  }

  /** A batch in flight is already reading this address's contract facts. */
  private inflightAddress(address: Address): boolean {
    for (const u of this.inflight) if (this.store.identities.get(u)?.boundAddress === address) return true;
    return false;
  }

  /** Referenced transactions the worker hasn't checked: a found one stays found; a missing one is asked again after a day. */
  private dueRefs(now: number): Hex[] {
    const out: Hex[] = [];
    for (const a of this.store.attestations.values()) {
      for (const hash of referencesIn(a.attestationType, a.variant, a.data)) {
        const r: TxRefFact | null = this.advisories.txRef(hash);
        if (!r || (!r.found && now - r.at > this.opts.staleMs)) out.push(hash);
        if (out.length >= this.opts.txRefBatch) return out;
      }
    }
    return out;
  }

  private checkRefs() {
    if (!this.opts.canReadRpc()) return;
    if (this.checkingRefs) return;
    const due = this.dueRefs(Date.now());
    if (due.length === 0) return;
    this.checkingRefs = true;
    Promise.all(
      [...new Set(due)].map(async (hash) => {
        const found = await withRpcWorkload("enrichment", "transaction-reference", () => this.client.getTransaction({ hash })).then(() => true).catch(() => false);
        return [hash, { found, at: Date.now() }] as const;
      }),
    )
      .then((rows) => this.advisories.write({ txRefs: new Map(rows) }))
      .catch(() => {})
      .finally(() => {
        this.checkingRefs = false;
      });
  }

  private lastBackfillAt = 0;

  /**
   * The slow backfill: one out-of-date card, newest first, no more often than `backfillPerHour`
   * allows, and only when the worker is idle. A record with its URIs stored costs no chain read;
   * one without costs up to two (token URI, registry URI). Event-only mode only - elsewhere the
   * worker's own pass reads them.
   */
  private backfillOne() {
    const perHour = this.opts.backfillPerHour;
    const now = Date.now();
    if (!this.opts.eventOnly || !(perHour > 0) || now - this.lastBackfillAt < 3_600_000 / perHour) return;
    const id = this.newestFirst().find((i) => this.cardOutdated(i) && !this.inflight.has(i.ubid) && !this.backingOff(i.ubid, now));
    if (!id) return;
    this.lastBackfillAt = now;
    this.inflightBatches++;
    this.inflight.add(id.ubid);
    this.refreshMany([id])
      .catch(() => {})
      .finally(() => {
        this.inflight.delete(id.ubid);
        this.inflightBatches--;
      });
  }

  private pump() {
    if (!this.timer) return;
    this.opts.ticked();
    // The one-off pass over cards stored with a whole document for an address: a few a tick, then nothing.
    if (this.opts.canFetch()) this.advisories.compactSources();
    if (!this.opts.canReadRpc()) {
      // The chain allowance is spent (the day's, most often, by a morning of new records). What
      // needs none of it still goes: the files that weren't there are fetched again all the same.
      if (this.opts.canFetch()) while (this.inflightBatches < this.opts.concurrency) {
        const ids = this.fetchOnly(Date.now());
        if (ids.length === 0) break;
        this.launch(ids);
      }
      return;
    }
    if (!this.requestedCardBusy) for (const ubid of this.requestedCards) {
      this.requestedCards.delete(ubid);
      const id = this.store.identities.get(ubid);
      if (!id || !this.requestable(id) || this.inflight.has(ubid) || !this.cardDue(id, Date.now()) || this.backingOff(ubid, Date.now())) continue;
      this.requestedCardBusy = true;
      this.inflight.add(ubid);
      void this.refreshMany([id], false, true).catch(() => {}).finally(() => {
        this.inflight.delete(ubid);
        this.requestedCardBusy = false;
        if (this.timer) this.pump();
      });
      break;
    }
    this.readHoldersOnly();
    while (this.inflightBatches < this.opts.concurrency) {
      const ids = this.nextBatch();
      if (ids.length === 0) {
        if (!this.firstPassDone && this.inflightBatches === 0 && this.read >= this.store.identities.size && this.store.identities.size > 0) {
          this.firstPassDone = true;
          this.opts.log(`Advisories: ${this.read} identities read in ${((Date.now() - this.startedAt) / 1000).toFixed(1)}s`);
        }
        // Nothing else waiting: the references, a few at a time.
        if (this.inflightBatches === 0 && !this.opts.eventOnly) this.checkRefs();
        if (this.inflightBatches === 0) this.backfillOne();
        break;
      }
      this.launch(ids);
    }
  }

  /** Read a batch in the background, and look for the next once it is done. */
  private launch(ids: IdentityState[]) {
    this.inflightBatches++;
    for (const id of ids) this.inflight.add(id.ubid);
    this.refreshMany(ids)
      .catch(() => {})
      .then(() => sleep(this.opts.gapMs))
      .finally(() => {
        for (const id of ids) this.inflight.delete(id.ubid);
        this.inflightBatches--;
        this.pump();
      });
  }
}

/**
 * The transaction hashes a statement cites: a rating's or review's variant slot, an interaction's
 * reference bytes. Zero is "no reference".
 */
export function referencesIn(attestationType: number, variant: Hex, data: Hex): Hex[] {
  // RATING (3) and REVIEW (4) cite through the variant. INTERACTION (5) carries it after the
  // score byte, and falls back to the variant when its payload is too short - as the app reads it.
  let ref: string | null = null;
  if (attestationType === 3 || attestationType === 4) ref = variant;
  else if (attestationType === 5) ref = data.length >= 68 ? "0x" + data.slice(4, 68) : variant;
  return ref && ref.toLowerCase() !== ZERO32 ? [ref.toLowerCase() as Hex] : [];
}

export type IdentityView = ReturnType<ViewCache["view"]>;
