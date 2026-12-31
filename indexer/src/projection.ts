import type { Address, Hex } from "viem";
import {
  ACCOUNT_STANDARDS,
  AttestationType,
  computeAttestationId,
  computeUbid,
  Standard,
} from "./ubid.js";

/** One decoded, ordered log. `logIndex` is block-scoped so (blockNumber, logIndex) totally orders. */
export interface LogEvent {
  blockNumber: bigint;
  logIndex: number;
  eventName: string;
  args: Record<string, unknown>;
  /** The transaction that emitted it, when the source knows (synthetic test events don't). */
  transactionHash?: Hex;
  /**
   * What `block.number` was inside the contract when it emitted this - it sits in every
   * attestationId preimage. On Ethereum-like chains that is the log's own block. On
   * Arbitrum-style chains (Robinhood Chain) `block.number` is the parent chain's block, which
   * the node reports as the L2 block's `l1BlockNumber`. Unset means "same as blockNumber".
   */
  contractBlockNumber?: bigint;
}

/**
 * One line of an identity's audit trail: an event that touched it, what it did, and whether
 * it counted. `dropped` is an event that failed its own consistency check (a UBID or
 * attestation id that does not match its fields); `inert` is a revocation by someone other
 * than the attester. Both are kept, because the trail is the whole story, not the winning one.
 */
export interface HistoryEntry {
  order: OrderKey;
  transactionHash: Hex | null;
  eventName: string;
  /** Who did it, when the event says. */
  actor: Address | null;
  /** What it did, in plain words. */
  effect: string;
  outcome: "applied" | "dropped" | "inert";
  /** Emitted before the adapter's v0.0.17 upgrade (see ProjectionStore.upgradeBlock). */
  legacy?: true;
}

export type EmitterClass = "collection" | "owner-or-delegate" | "self" | "external";

export interface OrderKey {
  blockNumber: bigint;
  logIndex: number;
}

export interface IdentityState {
  ubid: Hex;
  standard: Standard;
  boundAddress: Address;
  tokenId: bigint;
  /** true once any CounterfactualAgentRegistered has been applied. */
  claimed: boolean;
  agentURI: string | null;
  metadata: Map<string, Hex>;
  agentWallet: Address | null;
  lastEvent: (OrderKey & { emitter: Address; eventName: string }) | null;
  /** Order position of the first event whose emitter != boundAddress (token standards only). */
  firstOwnerAuthored: OrderKey | null;
  /** Trust flag: a collection-authored event was applied after an owner-authored one existed. */
  collectionAuthoredAfterOwner: boolean;
  /** Whether the most recent applied event was collection-authored (emitter == boundAddress). */
  lastEventCollectionAuthored: boolean;
  /**
   * ERC-8004 agent ids whose stored binding derives this same UBID (the registration join), in
   * log order. The last is the live agent; registering the token again supersedes the ones before
   * it, which stay here for the history and for search but not for the profile (SPEC §1 J-2).
   */
  agentIds: bigint[];
  /** The first event that brought this identity into being - what "newest" means in a list. */
  created: OrderKey;
}

export interface AgentState {
  agentId: bigint;
  standard: Standard;
  boundAddress: Address;
  tokenId: bigint;
  ubid: Hex;
  registeredBy: Address;
  metadata: Map<string, Hex>;
  agentURI: string | null;
  agentWallet: Address | null;
}

export interface WalletDesignation {
  account: Address;
  ubid: Hex;
  setBy: Address;
  order: OrderKey;
}

export interface AttestationRecord {
  attestationId: Hex;
  attester: Address;
  attestationType: AttestationType;
  ubid: Hex;
  variant: Hex;
  data: Hex;
  order: OrderKey;
  /** The transaction that made it, when the source knows. */
  transactionHash: Hex | null;
  /** The block number in the id's preimage - the contract's block.number, which on Arbitrum-style
   *  chains is the parent chain's block, not the log's. */
  contractBlockNumber: bigint;
  revoked: boolean;
  /** The revocation that took it down, while it is down. */
  revocation: { revoker: Address; order: OrderKey; transactionHash: Hex | null } | null;
}

export interface DroppedEvent {
  eventName: string;
  order: OrderKey;
  reason: string;
}

function later(a: OrderKey, b: OrderKey): boolean {
  return a.blockNumber > b.blockNumber || (a.blockNumber === b.blockNumber && a.logIndex > b.logIndex);
}

/** One project's identities and what they add up to (`StoreView.projectRollup`). */
export interface ProjectRollup {
  ubids: Hex[];
  standards: Standard[];
  stars: number;
  ratingSum: number;
  ratings: number;
}

/**
 * What can be read about the registry, whatever holds it. The fold holds it in memory
 * (ProjectionStore, below); a process that only answers requests reads the same state from the
 * rows the fold writes (sqlstore.ts). The rules that turn statements into a reputation and an
 * address into "who operates this" are here, written once, over four things either can give:
 * an identity by its UBID, the statements about a UBID, the wallet designation of an address,
 * and which chain and adapter this is.
 */
export abstract class StoreView {
  abstract readonly chainId: bigint;
  abstract readonly adapter: Address;
  abstract readonly upgradeBlock: bigint | null;
  /** The identity with this UBID, if there is one. */
  abstract identity(ubid: Hex): IdentityState | undefined;
  /** Every statement made about one UBID, in log order - whether or not an identity has that UBID. */
  abstract attestationsAbout(ubid: Hex): readonly AttestationRecord[];
  /** The latest wallet-UBID designation an address made; null when it made none or cleared it. */
  abstract designation(address: Address): WalletDesignation | null;
  /** An ERC-8004 agent as the registry's events left it. */
  abstract agent(agentId: bigint): AgentState | undefined;
  /** One statement by its id. */
  abstract attestation(id: Hex): AttestationRecord | undefined;
  /** Every event that touched a UBID, in log order; empty for one nothing has touched. */
  abstract historyOf(ubid: Hex): readonly HistoryEntry[];
  /** Every identity's UBID, what it is bound to and under which standard, in the order they came to be. */
  abstract identityRefs(): Iterable<{ ubid: Hex; boundAddress: Address; standard: Standard }>;
  /**
   * What a table of projects adds up, a project (a bound address) at a time: its identities in
   * the order they came to be, the standards among them in the order each first appeared, their
   * stars, and their ratings - the sum of every rater's latest live rating and how many there are.
   */
  abstract projectRollup(): Map<Address, ProjectRollup>;
  /** The UBIDs anything has been said about. */
  abstract attestedUbids(): Set<Hex>;
  /** The identities bound to one contract or address, in the order they came to be. */
  abstract identitiesBoundTo(address: Address): IdentityState[];
  /** Star counts by UBID, the rule `reputation` uses: for every identity, or for those bound to one address. */
  abstract starCounts(bound?: Address): Map<Hex, number>;
  /** How many distinct contracts and addresses identities are bound to, and how many identities have an agent minted. */
  abstract registryCounts(): { projects: number; registered: number };
  /** How many of each there are: the figures an overview gives. */
  abstract counts(): { identities: number; attestations: number; agents: number; dropped: number; inertRevocations: number };

  /** Did the older implementation emit this? See upgradeBlock. */
  isLegacy(order: OrderKey): boolean {
    return this.upgradeBlock !== null && order.blockNumber < this.upgradeBlock;
  }

  /** State-class projection: latest live statement per (attester, ubid, type). Spec §6. */
  liveStateValue(ubid: Hex, attester: Address, type: AttestationType): AttestationRecord | null {
    let best: AttestationRecord | null = null;
    for (const a of this.attestationsAbout(ubid)) {
      if (a.revoked || a.ubid !== ubid || a.attester !== attester || a.attestationType !== type) continue;
      if (!best || later(a.order, best.order)) best = a;
    }
    return best;
  }

  protected attestersOf(ubid: Hex, type: AttestationType): Set<Address> {
    const out = new Set<Address>();
    for (const a of this.attestationsAbout(ubid)) {
      if (a.attestationType === type) out.add(a.attester);
    }
    return out;
  }

  /** Payload validity is a read-time rule (§3): malformed payloads are invalid, not reverted. */
  static payloadByte(data: Hex): number | null {
    if (data.length !== 4) return null; // exactly one byte: 0x + 2 chars
    return parseInt(data.slice(2), 16);
  }

  reputation(ubid: Hex) {
    // STAR aggregates by counting attesters whose live value is 1. The attesters are returned
    // alongside the count, because the count alone cannot answer "have I starred this?" - which
    // a toggle in a UI has to know.
    const starredBy: Address[] = [];
    for (const attester of this.attestersOf(ubid, AttestationType.STAR)) {
      const live = this.liveStateValue(ubid, attester, AttestationType.STAR);
      if (live && StoreView.payloadByte(live.data) === 1) starredBy.push(attester);
    }
    const stars = starredBy.length;
    // RATING aggregates by averaging each attester's live value; 0-100, invalid at read otherwise.
    // RATING is the agent-level opinion: one live statement per attester, latest wins. Its
    // payload is the 0-100 score, optionally followed by review text (UTF-8). A rating's text is
    // the attester's review; re-rating supersedes both - earlier versions stay in the history.
    const ratings: { attester: Address; value: number }[] = [];
    const ratingReviews: ReviewView[] = [];
    for (const attester of this.attestersOf(ubid, AttestationType.RATING)) {
      const live = this.liveStateValue(ubid, attester, AttestationType.RATING);
      if (!live) continue;
      // The score is the first byte; anything after it is the review text.
      const value = live.data.length >= 4 ? parseInt(live.data.slice(2, 4), 16) : null;
      if (value === null || Number.isNaN(value) || value > 100) continue;
      ratings.push({ attester, value });
      const text = ratingText(live.data);
      if (text) ratingReviews.push({ attester, text, score: value, order: live.order, attestationId: live.attestationId, reference: live.variant, source: "rating" });
    }
    const ratingAverage = ratings.length
      ? ratings.reduce((sum, r) => sum + r.value, 0) / ratings.length
      : null;

    // Stream classes accumulate all live statements, each individually valid or not at read.
    // REVIEW is a comment: text with no score, written by the explorer's "Comment without a score".
    const about = this.attestationsAbout(ubid);
    const legacyReviews: ReviewView[] = about
      .filter((a) => !a.revoked && a.ubid === ubid && a.attestationType === AttestationType.REVIEW && a.data !== "0x")
      .map((a) => ({ attester: a.attester, text: hexToUtf8(a.data), score: null, order: a.order, attestationId: a.attestationId, reference: a.variant, source: "review" as const }));
    const reviews = [...ratingReviews, ...legacyReviews].sort((a, b) =>
      a.order.blockNumber === b.order.blockNumber ? a.order.logIndex - b.order.logIndex : a.order.blockNumber < b.order.blockNumber ? -1 : 1,
    );

    const interactions = about
      .filter((a) => !a.revoked && a.ubid === ubid && a.attestationType === AttestationType.INTERACTION)
      .map((a) => decodeInteraction(a))
      .filter((x): x is NonNullable<typeof x> => x !== null);

    // CONFIRM_ACCOUNT counts only while the identity's current forward `account` metadata
    // names the attester — the live, indexer-mediated mutual check.
    const identity = this.identity(ubid);
    const confirmedAccounts: { attester: Address; verified: boolean }[] = [];
    for (const attester of this.attestersOf(ubid, AttestationType.CONFIRM_ACCOUNT)) {
      const live = this.liveStateValue(ubid, attester, AttestationType.CONFIRM_ACCOUNT);
      if (!live) continue;
      confirmedAccounts.push({ attester, verified: identityNamesAccount(identity, attester) });
    }

    return { stars, starredBy, ratingAverage, ratings, reviews, interactions, confirmedAccounts };
  }

  /**
   * Wallet reverse-resolution: "who operates this address?"
   *
   * Two ways an address resolves, and they are not the same relationship:
   *
   *  - `self`: the address IS an agent. An ACCOUNT record's controller is the address itself, and its
   *    UBID is derivable from the address alone - no designation is needed or possible, so this
   *    needs no mutual-pointing check. Nothing can fake it: only the address can bind it.
   *  - `designation`: the address is the OPERATING WALLET of an agent controlled elsewhere (a token, a
   *    contract). That is a claim by the wallet, so it carries the mutual-pointing check.
   *
   * Both can hold at once. Returning null means neither does.
   */
  resolveWallet(account: Address) {
    const addr = account.toLowerCase() as Address;

    const selfUbid = computeUbid(this.chainId, this.adapter, Standard.ACCOUNT, addr, 0n)
      .toLowerCase() as Hex;
    const self = this.identity(selfUbid) ?? null;

    const designation = this.designation(addr);
    const identity = designation ? this.identity(designation.ubid) ?? null : null;

    if (!self && !designation) return null;
    return {
      self,
      designation,
      identity,
      verified: identity !== null && designation !== null && identity.agentWallet === designation.account,
    };
  }
}

/**
 * The event-sourced database. Feed it decoded logs in (blockNumber, logIndex) order via apply();
 * read the projected state through the query methods. Reorg handling is replay: throw the store
 * away and re-apply the canonical log.
 */
export class ProjectionStore extends StoreView {
  readonly chainId: bigint;
  readonly adapter: Address;
  /**
   * The block the adapter was upgraded to v0.0.17 in, where its history starts earlier than that
   * (Ethereum, Base). Registrations before it came from older implementations, which emitted the
   * same registration events (AgentBound, AgentURISet, AgentWalletSet, MetadataSet) and stored the
   * same binding hash, with no UBID in them - the UBID is derived from the binding's coordinates,
   * as it is for v0.0.17's AgentBound. Their counterfactual claims hashed UBIDs another way and
   * fail I-1 like any mismatched claim (SPEC H-1). History entries before it are marked `legacy`.
   * Null: everything indexed is v0.0.17.
   */
  readonly upgradeBlock: bigint | null;

  identities = new Map<Hex, IdentityState>();
  agents = new Map<bigint, AgentState>();
  /** Latest wallet-UBID designation per account (null after a clear). */
  walletUbid = new Map<Address, WalletDesignation | null>();
  attestations = new Map<Hex, AttestationRecord>();
  /** The same records by the UBID they are about, in log order, so reading one identity's
   *  reputation looks at its own statements and not the whole registry's. Written with `attestations`. */
  private readonly attestationsByUbid = new Map<Hex, AttestationRecord[]>();
  /** Revocations that matched no statement or the wrong revoker: recorded, inert (spec §5 rules 3-4). */
  inertRevocations: { attestationId: Hex; revoker: Address; order: OrderKey }[] = [];
  dropped: DroppedEvent[] = [];
  /** Every event that touched an identity, per UBID, in log order - see HistoryEntry. */
  history = new Map<Hex, HistoryEntry[]>();

  private lastApplied: OrderKey | null = null;

  constructor(chainId: bigint, adapter: Address, upgradeBlock: bigint | null = null) {
    super();
    this.chainId = chainId;
    this.adapter = adapter.toLowerCase() as Address;
    this.upgradeBlock = upgradeBlock;
  }

  /** Back to empty, in place - the first step of a reorg rewind, before the log is folded again.
   *  In place because the server, the view cache and the cards all hold this one store. */
  reset(): void {
    this.identities.clear();
    this.agents.clear();
    this.walletUbid.clear();
    this.attestations.clear();
    this.attestationsByUbid.clear();
    this.inertRevocations.length = 0;
    this.dropped.length = 0;
    this.history.clear();
    this.lastApplied = null;
    this.touched.clear();
    this.touchedWallets.clear();
    this.generation++;
  }

  private readonly listeners: ((ubid: Hex) => void)[] = [];
  /** Be told, as it happens, each UBID an event touches: for whoever keeps a short list of what to look at again (views.ts). */
  onTouched(heard: (ubid: Hex) => void): void {
    this.listeners.push(heard);
  }

  private touchedWallets = new Set<Address>();
  /** The addresses whose wallet designation changed since this was last asked. */
  drainTouchedWallets(): Set<Address> {
    const out = this.touchedWallets;
    this.touchedWallets = new Set();
    return out;
  }

  identity(ubid: Hex): IdentityState | undefined {
    return this.identities.get(ubid);
  }

  attestationsAbout(ubid: Hex): readonly AttestationRecord[] {
    return this.attestationsByUbid.get(ubid) ?? [];
  }

  designation(address: Address): WalletDesignation | null {
    return this.walletUbid.get(address) ?? null;
  }

  agent(agentId: bigint): AgentState | undefined {
    return this.agents.get(agentId);
  }

  attestation(id: Hex): AttestationRecord | undefined {
    return this.attestations.get(id);
  }

  historyOf(ubid: Hex): readonly HistoryEntry[] {
    return this.history.get(ubid) ?? [];
  }

  identityRefs(): Iterable<IdentityState> {
    return this.identities.values();
  }

  projectRollup(): Map<Address, ProjectRollup> {
    const out = new Map<Address, ProjectRollup>();
    const attested = this.attestedUbids();
    for (const id of this.identities.values()) {
      const p = out.get(id.boundAddress) ?? { ubids: [], standards: [], stars: 0, ratingSum: 0, ratings: 0 };
      p.ubids.push(id.ubid);
      if (!p.standards.includes(id.standard)) p.standards.push(id.standard);
      // Reputation is folded only for identities that have statements: the rest have none.
      if (attested.has(id.ubid)) {
        const r = this.reputation(id.ubid);
        p.stars += r.stars;
        for (const x of r.ratings) p.ratingSum += x.value;
        p.ratings += r.ratings.length;
      }
      out.set(id.boundAddress, p);
    }
    return out;
  }

  identitiesBoundTo(address: Address): IdentityState[] {
    return [...this.identities.values()].filter((i) => i.boundAddress === address);
  }

  attestedUbids(): Set<Hex> {
    return new Set(this.attestationsByUbid.keys());
  }

  /** Kept until the registry they were counted from changes: an overview is asked for every few seconds by every open tab. */
  private counted: { key: string; projects: number; registered: number } | null = null;
  registryCounts(): { projects: number; registered: number } {
    // Identities only come to be and agents are only minted, so these say whether anything counted has changed.
    const key = `${this.generation}:${this.identities.size}:${this.agents.size}`;
    if (this.counted?.key !== key) {
      const bound = new Set<string>();
      let registered = 0;
      for (const i of this.identities.values()) {
        bound.add(i.boundAddress);
        if (i.agentIds.length > 0) registered++;
      }
      this.counted = { key, projects: bound.size, registered };
    }
    return this.counted;
  }

  counts() {
    return { identities: this.identities.size, attestations: this.attestations.size, agents: this.agents.size, dropped: this.dropped.length, inertRevocations: this.inertRevocations.length };
  }

  /** How many times the store has been emptied (reset): a table built from it before then is not this store's. */
  generation = 0;
  private touched = new Set<Hex>();
  /** The UBIDs events have touched since this was last asked, for whoever keeps a copy of them (readmodel.ts). */
  drainTouched(): Set<Hex> {
    const out = this.touched;
    this.touched = new Set();
    return out;
  }

  apply(ev: LogEvent): void {
    const order = { blockNumber: ev.blockNumber, logIndex: ev.logIndex };
    if (this.lastApplied && !later(order, this.lastApplied)) {
      throw new Error(
        `events applied out of order: ${order.blockNumber}:${order.logIndex} after ` +
          `${this.lastApplied.blockNumber}:${this.lastApplied.logIndex}`,
      );
    }
    this.lastApplied = order;

    switch (ev.eventName) {
      case "CounterfactualAgentRegistered":
      case "CounterfactualAgentURISet":
      case "CounterfactualMetadataSet":
      case "CounterfactualMetadataBatchSet":
      case "CounterfactualAgentWalletSet":
      case "CounterfactualAgentWalletUnset":
        this.applyCounterfactual(ev, order);
        break;
      case "AgentBound":
        this.applyAgentBound(ev, order);
        break;
      case "AgentURISet":
        this.withAgent(ev, (a) => (a.agentURI = ev.args.newURI as string), (a) => `ERC-8004 #${a.agentId}: registry URI set to ${JSON.stringify(a.agentURI)}.`);
        break;
      case "MetadataSet":
        this.withAgent(ev, (a) => a.metadata.set(ev.args.metadataKey as string, ev.args.metadataValue as Hex), (a) => `ERC-8004 #${a.agentId}: registry metadata "${ev.args.metadataKey as string}" set.`);
        break;
      case "AgentWalletSet":
        this.withAgent(ev, (a) => (a.agentWallet = (ev.args.newWallet as string).toLowerCase() as Address), (a) => `ERC-8004 #${a.agentId}: registry wallet set to ${a.agentWallet}.`);
        break;
      case "AgentWalletUnset":
        this.withAgent(ev, (a) => (a.agentWallet = null), (a) => `ERC-8004 #${a.agentId}: registry wallet unset.`);
        break;
      case "WalletUBIDSet":
        this.applyWalletUbidSet(ev, order);
        break;
      case "WalletUBIDCleared": {
        const account = (ev.args.account as string).toLowerCase() as Address;
        const previous = this.walletUbid.get(account);
        if (previous) this.record(previous.ubid, ev, order, account, `Wallet ${account} stopped pointing at this identity.`);
        this.walletUbid.set(account, null);
        this.touchedWallets.add(account);
        break;
      }
      case "Attested":
        this.applyAttested(ev, order);
        break;
      case "AttestationRevoked":
        this.applyRevoked(ev, order);
        break;
      default:
        break; // Upgraded, Initialized, OwnershipTransferred — not part of any projection
    }
  }

  private record(ubid: Hex, ev: LogEvent, order: OrderKey, actor: Address | null, effect: string, outcome: HistoryEntry["outcome"] = "applied"): void {
    const key = ubid.toLowerCase() as Hex;
    this.touched.add(key);
    for (const heard of this.listeners) heard(key);
    const list = this.history.get(key) ?? [];
    list.push({ order, transactionHash: ev.transactionHash ?? null, eventName: ev.eventName, actor, effect, outcome, ...(this.isLegacy(order) ? { legacy: true as const } : {}) });
    this.history.set(key, list);
  }

  // ---------------------------------------------------------------- counterfactual fold

  private identityFor(standard: Standard, boundAddress: Address, tokenId: bigint, order: OrderKey): IdentityState {
    const ubid = computeUbid(this.chainId, this.adapter, standard, boundAddress, tokenId);
    let id = this.identities.get(ubid);
    if (!id) {
      id = {
        created: order,
        ubid,
        standard,
        boundAddress,
        tokenId,
        claimed: false,
        agentURI: null,
        metadata: new Map(),
        agentWallet: null,
        lastEvent: null,
        firstOwnerAuthored: null,
        collectionAuthoredAfterOwner: false,
        lastEventCollectionAuthored: false,
        agentIds: [],
      };
      this.identities.set(ubid, id);
    }
    return id;
  }

  private applyCounterfactual(ev: LogEvent, order: OrderKey): void {
    const standard = Number(ev.args.standard) as Standard;
    const boundAddress = (ev.args.boundAddress as string).toLowerCase() as Address;
    const tokenId = BigInt(ev.args.tokenId as bigint);
    const claimedUbid = (ev.args.ubid as string).toLowerCase() as Hex;
    const emitter = (ev.args.emitter as string).toLowerCase() as Address;

    // Every counterfactual event is self-verifying: recompute the UBID from the event's own
    // coordinate fields and drop the event if it does not match its hash topic.
    const derived = computeUbid(this.chainId, this.adapter, standard, boundAddress, tokenId);
    if (derived.toLowerCase() !== claimedUbid) {
      this.dropped.push({ eventName: ev.eventName, order, reason: "ubid does not match coordinates" });
      this.record(claimedUbid, ev, order, emitter, "Dropped: the event's UBID does not match its own coordinates.", "dropped");
      return;
    }

    const id = this.identityFor(standard, boundAddress, tokenId, order);

    // Emitter-class bookkeeping (token standards only): collection-authored means the token
    // contract emitted for its own token. Used for trust flags, never for suppression —
    // v0.0.17's normative rule is plain latest-wins per UBID.
    const isTokenStandard = !ACCOUNT_STANDARDS.has(standard);
    const collectionAuthored = isTokenStandard && emitter === boundAddress;
    if (isTokenStandard && !collectionAuthored && id.firstOwnerAuthored === null) {
      id.firstOwnerAuthored = order;
    }
    if (collectionAuthored && id.firstOwnerAuthored !== null) {
      id.collectionAuthoredAfterOwner = true;
    }
    id.lastEventCollectionAuthored = collectionAuthored;
    id.lastEvent = { ...order, emitter, eventName: ev.eventName };

    const who = collectionAuthored ? "the collection contract" : "the holder";
    switch (ev.eventName) {
      case "CounterfactualAgentRegistered": {
        // A registration is a full re-statement: it resets URI and replaces the metadata map
        // with exactly the entries it carries.
        const entries = ev.args.metadata as { metadataKey: string; metadataValue: Hex }[];
        id.claimed = true;
        id.agentURI = ev.args.agentURI as string;
        id.metadata = new Map();
        for (const entry of entries) id.metadata.set(entry.metadataKey, entry.metadataValue);
        this.record(id.ubid, ev, order, emitter, `Claimed by ${who}: URI ${JSON.stringify(id.agentURI)}, ${entries.length} metadata ${entries.length === 1 ? "entry" : "entries"}. A claim restates the whole record.`);
        break;
      }
      case "CounterfactualAgentURISet":
        id.agentURI = ev.args.newURI as string;
        this.record(id.ubid, ev, order, emitter, `Agent URI set to ${JSON.stringify(id.agentURI)}.`);
        break;
      case "CounterfactualMetadataSet":
        id.metadata.set(ev.args.metadataKey as string, ev.args.metadataValue as Hex);
        this.record(id.ubid, ev, order, emitter, `Metadata "${ev.args.metadataKey as string}" set.`);
        break;
      case "CounterfactualMetadataBatchSet": {
        const entries = ev.args.metadata as { metadataKey: string; metadataValue: Hex }[];
        for (const entry of entries) id.metadata.set(entry.metadataKey, entry.metadataValue);
        this.record(id.ubid, ev, order, emitter, `Metadata set: ${entries.map((e) => `"${e.metadataKey}"`).join(", ")}.`);
        break;
      }
      case "CounterfactualAgentWalletSet":
        id.agentWallet = (ev.args.newWallet as string).toLowerCase() as Address;
        this.record(id.ubid, ev, order, emitter, `Operating wallet set to ${id.agentWallet}. The wallet still has to point back for the link to count.`);
        break;
      case "CounterfactualAgentWalletUnset":
        id.agentWallet = null; // field-level: the rest of the claim stands
        this.record(id.ubid, ev, order, emitter, "Operating wallet unset.");
        break;
    }
  }

  // ---------------------------------------------------------------- registration join

  private applyAgentBound(ev: LogEvent, order: OrderKey): void {
    const agentId = BigInt(ev.args.agentId as bigint);
    const standard = Number(ev.args.standard) as Standard;
    const boundAddress = (ev.args.boundAddress as string).toLowerCase() as Address;
    const tokenId = BigInt(ev.args.tokenId as bigint);
    const ubid = computeUbid(this.chainId, this.adapter, standard, boundAddress, tokenId);

    this.agents.set(agentId, {
      agentId,
      standard,
      boundAddress,
      tokenId,
      ubid,
      registeredBy: (ev.args.registeredBy as string).toLowerCase() as Address,
      metadata: new Map(),
      agentURI: null,
      agentWallet: null,
    });

    // The join is by construction: the stored binding derives the same UBID as the
    // counterfactual claims for these coordinates. No link assertion exists or is needed.
    const id = this.identityFor(standard, boundAddress, tokenId, order);
    const superseded = id.agentIds.filter((a) => a !== agentId);
    if (!id.agentIds.includes(agentId)) id.agentIds.push(agentId);
    const registeredBy = (ev.args.registeredBy as string).toLowerCase() as Address;
    this.record(id.ubid, ev, order, registeredBy, `ERC-8004 agent #${agentId} minted on the shared registry.${superseded.length ? ` It supersedes #${superseded.map(String).join(", #")}: the record follows this agent now.` : ""}`);
  }

  private withAgent(ev: LogEvent, fn: (a: AgentState) => void, effect?: (a: AgentState) => string): void {
    const agent = this.agents.get(BigInt(ev.args.agentId as bigint));
    if (!agent) return;
    fn(agent);
    if (effect) this.record(agent.ubid, ev, { blockNumber: ev.blockNumber, logIndex: ev.logIndex }, null, effect(agent));
  }

  // ---------------------------------------------------------------- wallet UBID

  private applyWalletUbidSet(ev: LogEvent, order: OrderKey): void {
    const account = (ev.args.account as string).toLowerCase() as Address;
    const standard = Number(ev.args.standard) as Standard;
    const boundAddress = (ev.args.boundAddress as string).toLowerCase() as Address;
    const tokenId = BigInt(ev.args.tokenId as bigint);
    const claimedUbid = (ev.args.ubid as string).toLowerCase() as Hex;

    const derived = computeUbid(this.chainId, this.adapter, standard, boundAddress, tokenId);
    if (derived.toLowerCase() !== claimedUbid) {
      this.dropped.push({ eventName: ev.eventName, order, reason: "ubid does not match coordinates" });
      this.record(claimedUbid, ev, order, account, "Dropped: the wallet designation's UBID does not match its coordinates.", "dropped");
      return;
    }
    const setBy = (ev.args.setBy as string).toLowerCase() as Address;
    this.walletUbid.set(account, { account, ubid: claimedUbid, setBy, order });
    this.touchedWallets.add(account);
    this.record(claimedUbid, ev, order, setBy, `Wallet ${account} pointed at this identity${setBy !== account ? ` (set by ${setBy})` : ""}. Verified only while the record names it back.`);
  }

  // ---------------------------------------------------------------- attestations (spec §5)

  private applyAttested(ev: LogEvent, order: OrderKey): void {
    const attester = (ev.args.attester as string).toLowerCase() as Address;
    const attestationType = Number(ev.args.attestationType) as AttestationType;
    const ubid = (ev.args.ubid as string).toLowerCase() as Hex;
    const attestationId = (ev.args.attestationId as string).toLowerCase() as Hex;
    const variant = (ev.args.variant as string).toLowerCase() as Hex;
    const data = ((ev.args.data as string) ?? "0x").toLowerCase() as Hex;

    const derived = computeAttestationId(
      this.chainId,
      this.adapter,
      attester,
      ubid,
      attestationType,
      ev.contractBlockNumber ?? order.blockNumber,
      variant,
      data,
    );
    if (derived.toLowerCase() !== attestationId) {
      this.dropped.push({ eventName: ev.eventName, order, reason: "attestationId does not match fields" });
      this.record(ubid, ev, order, attester, `Dropped: a ${ATTESTATION_LABEL[attestationType] ?? "statement"} whose id does not match its fields.`, "dropped");
      return;
    }

    const existing = this.attestations.get(attestationId);
    if (existing) {
      // Rule 1 (collapse): byte-identical content is one statement. Rule 3: re-emitting a
      // revoked id in log order reactivates it.
      const was = existing.revoked ? "reactivated" : "restated";
      existing.revoked = false;
      existing.revocation = null;
      existing.order = order;
      existing.transactionHash = ev.transactionHash ?? null;
      this.record(ubid, ev, order, attester, `${describeAttestation(attestationType, data)} ${was} (same statement, same id).`);
      return;
    }
    const made: AttestationRecord = {
      attestationId,
      attester,
      attestationType,
      ubid,
      variant,
      data,
      order,
      transactionHash: ev.transactionHash ?? null,
      contractBlockNumber: ev.contractBlockNumber ?? order.blockNumber,
      revoked: false,
      revocation: null,
    };
    this.attestations.set(attestationId, made);
    const about = this.attestationsByUbid.get(ubid);
    if (about) about.push(made);
    else this.attestationsByUbid.set(ubid, [made]);
    this.record(ubid, ev, order, attester, `${describeAttestation(attestationType, data)}${variant !== ZERO32 ? ` referencing ${variant}` : ""}.`);
  }

  private applyRevoked(ev: LogEvent, order: OrderKey): void {
    const attestationId = (ev.args.attestationId as string).toLowerCase() as Hex;
    const revoker = (ev.args.revoker as string).toLowerCase() as Address;
    const statement = this.attestations.get(attestationId);
    // Rule 4: a revocation changes state only when its caller is the statement's attester.
    // Everything else — unknown id, zero id, wrong revoker — is recorded, inert history.
    if (statement && statement.attester === revoker) {
      statement.revoked = true;
      statement.revocation = { revoker, order, transactionHash: ev.transactionHash ?? null };
      this.record(statement.ubid, ev, order, revoker, `${describeAttestation(statement.attestationType, statement.data)} revoked by its attester.`);
    } else {
      this.inertRevocations.push({ attestationId, revoker, order });
      if (statement) this.record(statement.ubid, ev, order, revoker, `Revocation ignored: ${revoker} is not the attester of that ${ATTESTATION_LABEL[statement.attestationType] ?? "statement"}.`, "inert");
    }
  }

  // ---------------------------------------------------------------- read-side projections

  /**
   * Every record's star count, in one pass over the statements: the same rule as `reputation`
   * (each attester's latest live STAR, counted where it is 1), for sorting a whole list by stars
   * without folding each record's reputation.
   */
  starCounts(): Map<Hex, number> {
    const latest = new Map<string, AttestationRecord>();
    for (const a of this.attestations.values()) {
      if (a.revoked || a.attestationType !== AttestationType.STAR) continue;
      const key = `${a.ubid}:${a.attester}`;
      const best = latest.get(key);
      if (!best || later(a.order, best.order)) latest.set(key, a);
    }
    const out = new Map<Hex, number>();
    for (const a of latest.values()) if (StoreView.payloadByte(a.data) === 1) out.set(a.ubid, (out.get(a.ubid) ?? 0) + 1);
    return out;
  }

}

/** A review as the API shows it: from a rating's text, or a REVIEW statement (a comment, no score). */
export interface ReviewView {
  attester: Address;
  text: string;
  /** The score it came with; null for a comment. */
  score: number | null;
  order: OrderKey;
  attestationId: Hex;
  reference: Hex;
  source: "rating" | "review";
}

/** The text after a rating's score byte, when it decodes as UTF-8 with no control characters. */
export function ratingText(data: Hex): string | null {
  if (data.length <= 4) return null;
  try {
    const bytes = new Uint8Array((data.slice(4).match(/.{2}/g) ?? []).map((b) => parseInt(b, 16)));
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes).trim();
    return text.length > 0 && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text) ? text : null;
  } catch {
    return null;
  }
}

function hexToUtf8(data: Hex): string {
  const bytes = data.slice(2).match(/.{2}/g) ?? [];
  return new TextDecoder().decode(new Uint8Array(bytes.map((b) => parseInt(b, 16))));
}

function decodeInteraction(a: AttestationRecord) {
  const raw = a.data.slice(2);
  if (raw.length < 66) return null; // ≥ 33 bytes: score(1) + reference(32)
  const score = parseInt(raw.slice(0, 2), 16);
  if (score > 100) return null;
  return {
    attester: a.attester,
    attestationId: a.attestationId,
    score,
    reference: ("0x" + raw.slice(2, 66)) as Hex,
    text: hexToUtf8(("0x" + raw.slice(66)) as Hex),
    order: a.order,
  };
}

function identityNamesAccount(identity: IdentityState | null | undefined, account: Address): boolean {
  if (!identity) return false;
  const needle = account.slice(2).toLowerCase();
  for (const [key, value] of identity.metadata) {
    if (key === "account" || key.startsWith("account[")) {
      if (value.toLowerCase().includes(needle)) return true;
    }
  }
  return false;
}

const ZERO32 = ("0x" + "00".repeat(32)) as Hex;

const ATTESTATION_LABEL: Record<number, string> = {
  [AttestationType.CONFIRM_ACCOUNT]: "account confirmation",
  [AttestationType.STAR]: "star",
  [AttestationType.RATING]: "rating",
  [AttestationType.REVIEW]: "comment",
  [AttestationType.INTERACTION]: "transaction record",
};

/** A statement in words, with its value where the value is short enough to say. */
function describeAttestation(type: AttestationType, data: Hex): string {
  const label = ATTESTATION_LABEL[type] ?? `type ${type} statement`;
  const first = parseInt(data.slice(2, 4), 16);
  switch (type) {
    case AttestationType.STAR:
      return data === "0x01" ? "Star given" : "Star withdrawn";
    case AttestationType.RATING: {
      if (Number.isNaN(first)) return "Rating (unreadable)";
      const text = ratingText(data);
      return text ? `Rating ${first}/100 with review: ${JSON.stringify(text.length > 80 ? `${text.slice(0, 77)}…` : text)}` : `Rating ${first}/100`;
    }
    case AttestationType.INTERACTION:
      return Number.isNaN(first) ? "Transaction record (unreadable)" : `Transaction record scored ${first}/100`;
    case AttestationType.REVIEW: {
      const text = hexToUtf8(data);
      return `Review: ${JSON.stringify(text.length > 80 ? `${text.slice(0, 77)}…` : text)}`;
    }
    default:
      return label.charAt(0).toUpperCase() + label.slice(1);
  }
}
