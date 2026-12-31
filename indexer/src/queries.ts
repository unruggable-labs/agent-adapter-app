import type { Address, Hex } from "viem";
import { ProjectionStore, type AttestationRecord, type IdentityState, type OrderKey, type StoreView } from "./projection.js";
import { ACCOUNT_STANDARDS, ATTESTATION_TYPE_NAMES, AttestationType, Standard, STANDARD_NAMES } from "./ubid.js";
import { shownPicture } from "./pictures.js";
import type { ListingState, TokenRead } from "./tokens.js";
import type { EnsRead } from "./ens.js";
import type { IdentityView, ViewReader } from "./views.js";
import { registrationOf, type BoundToken, type CollectionRef, type IdentityOrder, type IdentityRef, type Tables } from "./readmodel.js";

/**
 * The read side as questions, not dumps: a page of identities, the hits for a search box, what
 * one address is and has done, a page of statements. The app asks these instead of downloading
 * the registry and filtering it itself.
 *
 * They are asked of a list of chains - one for a chain's own site, several for the multichain
 * explorer - and every row says which chain it is on. A UBID or an attestation id is unique
 * across chains (both are hashed over the adapter's ERC-7930 address, chain id included), so a
 * lookup by id needs no chain; an address isn't, so an address's answer gathers every chain.
 * Lists are newest first: within a chain by block and log index, as always; across chains by
 * block time, since block numbers on two chains don't compare.
 *
 * They run over the stores and view caches in memory, and they are careful about what that
 * costs: an identity's full view folds its reputation out of every attestation, so a page builds
 * views only for the rows it returns and searches on the cheap summary (labels, holder, card).
 */

/** One chain, as the queries see it. A ChainRuntime is one. */
export interface ChainScope {
  slug: string;
  label: string;
  /** The registry: the fold's own store in the indexing process, or its rows read back (sqlstore.ts). */
  store: StoreView;
  views: ViewReader;
  /** Every token of the collections records are bound to, where the chain keeps the lists (tokens.ts). */
  tokens?: TokenRead;
  /** The tables lists are asked of (readmodel.ts), where the chain keeps them. */
  readModel?: Tables;
  /** ENS names as controllers, on the chain that has them (ens.ts): what is known, and a way to ask for a token or a name to be read now. */
  ens?: { read: EnsRead; want(what: { token: [Address, string] } | { name: string }): void };
  /** When the block an order key points into was made, unix seconds, or null if unknown. */
  timeOf(order: OrderKey): number | null;
}

export interface Page<T> {
  items: T[];
  total: number;
  offset: number;
  limit: number;
}

type Reputation = IdentityView["reputation"];
type Timed<T extends { order: OrderKey }> = Omit<T, "order"> & { order: OrderKey & { timestamp: number | null } };

/**
 * An identity's reputation as the API gives it. The figures are exact. The lists are not the
 * whole of it: an identity can be starred, rated and reviewed by any number of addresses, so each
 * list is cut to a length (`ROW_LISTS` in a list's rows, `VIEW_LISTS` and `VIEW_ADDRESSES` on the
 * identity's own answer), the counts say how many there are, and the rest is paged at
 * `/api/attestations?ubid=<ubid>&type=<type>`. `viewer` answers "have I?" for one address,
 * whatever the lists hold.
 */
export type ReputationView = Pick<Reputation, "stars" | "ratingAverage" | "starredBy" | "ratings" | "confirmedAccounts"> & {
  /** How many addresses have a live rating. `ratings` may hold fewer. */
  ratingCount: number;
  /** How many reviews stand. `reviews` holds the newest, oldest first. */
  reviewCount: number;
  /** How many transactions are cited. `interactions` holds the newest. */
  interactionCount: number;
  reviews: Timed<Reputation["reviews"][number]>[];
  interactions: Timed<Reputation["interactions"][number]>[];
  /** What `?viewer=<address>` has said about this identity; present only when asked. */
  viewer?: { address: Address; starred: boolean; rating: number | null; confirmed: boolean };
};

export type ChainIdentityView = Omit<IdentityView, "reputation"> & {
  chain: string;
  created: OrderKey & { timestamp: number | null };
  lastEvent: (NonNullable<IdentityView["lastEvent"]> & { timestamp: number | null }) | null;
  reputation: ReputationView;
};

/** Entries of each reputation list in a row of a list: enough for a glance, bounded whatever the identity. */
const ROW_LISTS = 10;
/** Reviews and cited transactions on an identity's own answer: the newest of them. */
export const VIEW_LISTS = 100;
/** Addresses (who starred, who rated, which accounts confirmed) on an identity's own answer. */
export const VIEW_ADDRESSES = 500;

const DEFAULT_LIMIT = 25;
const MAX_LIMIT = 200;

function paging(p: URLSearchParams): { limit: number; offset: number } {
  const limit = Math.min(MAX_LIMIT, Math.max(1, Number.parseInt(p.get("limit") ?? "", 10) || DEFAULT_LIMIT));
  const offset = Math.max(0, Number.parseInt(p.get("offset") ?? "", 10) || 0);
  return { limit, offset };
}

function newestFirst(a: OrderKey, b: OrderKey): number {
  if (a.blockNumber !== b.blockNumber) return a.blockNumber > b.blockNumber ? -1 : 1;
  return b.logIndex - a.logIndex;
}

/**
 * Several chains' rows as one list, newest first. Each chain's rows are sorted exactly by block
 * and log index; the chains are then interleaved by block time. A row whose block time isn't
 * known yet takes the time of the newer row before it, so a chain's own order is never broken.
 */
function interleave<T>(chains: ChainScope[], rowsOf: (c: ChainScope) => T[], orderOf: (t: T) => OrderKey): { c: ChainScope; row: T }[] {
  const keyed: { c: ChainScope; row: T; t: number }[] = [];
  for (const c of chains) {
    const rows = rowsOf(c).sort((a, b) => newestFirst(orderOf(a), orderOf(b)));
    let t = Number.POSITIVE_INFINITY;
    for (const row of rows) {
      t = Math.min(t, c.timeOf(orderOf(row)) ?? t);
      keyed.push({ c, row, t });
    }
  }
  // Stable: rows of one chain keep their order, and equal times keep the chains' order.
  return chains.length > 1 ? keyed.sort((a, b) => b.t - a.t) : keyed;
}

/**
 * The fold's own store, for the lists that walk the registry: the way every list was answered
 * before the tables, and still the way where a chain keeps none (the demo, a test's store). A
 * process that only reads rows has no fold, and its lists come from the tables alone.
 */
function folded(c: ChainScope): ProjectionStore {
  if (c.store instanceof ProjectionStore) return c.store;
  throw new NotReady(`${c.slug}: its tables aren't ready yet - the indexing process is building them`);
}

/** The tables a request needs aren't there or aren't this shape: a moment during a deploy. The server answers 503, come back shortly. */
export class NotReady extends Error {}

const names = (p: URLSearchParams, key: string): Set<string> | null => {
  const v = p.get(key);
  return v ? new Set(v.split(",").map((s) => s.trim()).filter(Boolean)) : null;
};

/**
 * The view, saying which chain it is on. As a row of a list its reputation lists are cut short;
 * `full` is the identity's own answer, with longer ones and, for `viewer`, what that address has said.
 */
export function viewOf(c: ChainScope, id: IdentityState, full: { viewer?: Address } | null = null): ChainIdentityView {
  const v = c.views.view(id);
  const r = v.reputation;
  const lists = full ? VIEW_LISTS : ROW_LISTS;
  const addresses = full ? VIEW_ADDRESSES : ROW_LISTS;
  const timed = <T extends { order: OrderKey }>(x: T) => ({ ...x, order: { ...x.order, timestamp: c.timeOf(x.order) } });
  const viewer = full?.viewer;
  return {
    ...v, chain: c.slug,
    created: { ...v.created, timestamp: c.timeOf(v.created) },
    lastEvent: v.lastEvent ? { ...v.lastEvent, timestamp: c.timeOf(v.lastEvent) } : null,
    reputation: {
      stars: r.stars,
      ratingAverage: r.ratingAverage,
      ratingCount: r.ratings.length,
      reviewCount: r.reviews.length,
      interactionCount: r.interactions.length,
      starredBy: r.starredBy.slice(-addresses),
      ratings: r.ratings.slice(-addresses),
      confirmedAccounts: r.confirmedAccounts.slice(-addresses),
      // Oldest first, as they always were; the newest when there are more than fit.
      reviews: r.reviews.slice(-lists).map(timed),
      interactions: r.interactions.slice(-lists).map(timed),
      ...(viewer ? { viewer: {
        address: viewer,
        starred: r.starredBy.includes(viewer),
        rating: r.ratings.find((x) => x.attester === viewer)?.value ?? null,
        confirmed: r.confirmedAccounts.some((x) => x.attester === viewer),
      } } : {}),
    },
  };
}

/** Does the identity's text - what people call it - contain the query? */
function matchesText(views: ViewReader, id: IdentityState, q: string): boolean {
  const numeric = /^#?\d+$/.test(q) ? q.replace(/^#/, "") : null;
  if (numeric !== null) return id.tokenId.toString() === numeric || id.agentIds.some((agentId) => agentId.toString() === numeric);
  return views.searchText(id).includes(q);
}

/** Does a hex query prefix one of the identity's addresses or its UBID? */
function matchesHex(views: ViewReader, id: IdentityState, q: string): boolean {
  return id.ubid.startsWith(q) || id.boundAddress.startsWith(q) || !!id.agentWallet?.startsWith(q) || !!views.holder(id)?.startsWith(q);
}

/** What a record is called in a list, as the app shows it: the agent's name, else the token's label. */
const nameOf = (views: ViewReader, id: IdentityState): string => views.listName(id);
/** Names in order as people read them: no case, and "#2" before "#10". */
const byName = new Intl.Collator("en", { numeric: true, sensitivity: "base" }).compare;

const isHex = (q: string) => /^0x[0-9a-f]{1,64}$/.test(q);
const isAddress = (q: string) => /^0x[0-9a-f]{40}$/.test(q);

/** The chain whose store has this identity, if any. */
export function findIdentity<C extends ChainScope>(chains: C[], ubid: string): { c: C; id: IdentityState } | null {
  const key = ubid.toLowerCase() as Hex;
  for (const c of chains) {
    const id = c.store.identity(key);
    if (id) return { c, id };
  }
  return null;
}

/** How an identity exists: an ERC-8004 agent minted, a counterfactual claim, or neither yet. */
export type Registration = "registered" | "counterfactual" | "unclaimed";
export { registrationOf };

/** A page of identities, newest first. Filters: standard (names, comma-separated), registration
 *  (registered, counterfactual, unclaimed, comma-separated), bound, tokenId, q. `sort=stars` puts
 *  the most starred first, `sort=rating` the best rated (more raters first among the same average,
 *  the unrated last), `sort=tokenId` the lowest token id, `sort=name` by name, `sort=created` by
 *  when it was made. `dir=asc|desc` turns stars, rating, name and created round (the unrated stay
 *  last); ties stay newest first. */
export function listIdentities(chains: ChainScope[], p: URLSearchParams): Page<ChainIdentityView> {
  const { limit, offset } = paging(p);
  const standards = names(p, "standard");
  const registrations = names(p, "registration");
  const bound = p.get("bound")?.toLowerCase();
  // An address's page, a page at a time: what it holds (its own account record aside - that is
  // what it is, not what it holds), and the records that name it as their wallet.
  const holder = p.get("holder")?.toLowerCase();
  const wallet = p.get("wallet")?.toLowerCase();
  const not = p.get("not")?.toLowerCase();
  const tokenId = p.get("tokenId");
  const t = tokenId && /^\d+$/.test(tokenId) ? BigInt(tokenId) : null;
  const q = p.get("q")?.trim().toLowerCase();
  const from = p.has("from") ? Number(p.get("from")) : null;
  const to = p.has("to") ? Number(p.get("to")) : null;
  const sort = p.get("sort");
  // The way each order runs when `dir` doesn't say: a name from A, everything else from the most or the newest.
  const asc = p.get("dir") === "asc" || (sort === "name" && p.get("dir") !== "desc");
  const oldest = asc && (sort === null || sort === "created");
  // An unrated identity is last whichever way the rated ones run.
  const byRating = (a: { rating: number | null; raters: number }, b: { rating: number | null; raters: number }) =>
    a.rating === null || b.rating === null ? Number(a.rating === null) - Number(b.rating === null)
    : asc ? a.rating - b.rating || a.raters - b.raters : b.rating - a.rating || b.raters - a.raters;

  // Asked of the table where every chain keeps one (readmodel.ts): the UBIDs on this page, from
  // an index, and how many match - not every identity copied, filtered and sorted to find them.
  // Where a chain keeps no tables (the demo, a test's store) the list is worked out from the
  // store below, as it always was; both give the same list.
  const dated = from !== null || to !== null;
  if (chains.every((c) => c.readModel)) {
    for (const c of chains) c.readModel!.flush();
    if (chains.every((c) => c.readModel!.usable)) {
      const order: IdentityOrder = sort === "stars" ? (asc ? "starsAsc" : "stars") : sort === "rating" ? (asc ? "ratingAsc" : "rating") : sort === "tokenId" ? "tokenId" : oldest ? "oldest" : "newest";
      const filter = {
        standards: standards ? Object.entries(STANDARD_NAMES).filter(([, name]) => standards.has(name)).map(([n]) => Number(n)) : undefined,
        registrations: registrations ? [...registrations] : undefined,
        bound, holder, wallet, not,
        tokenId: t ?? undefined,
        q: q || undefined, from, to,
        // "Claimed in this window" goes by when the claim was made, not when the identity came to be.
        byClaim: dated && !!registrations?.has("claimed"),
      };
      // By name there is no index to walk: every match's name is read and put in order here, as
      // people read them (no case, "#2" before "#10"), newest first among the same name.
      const byNameOrder = sort === "name";
      let total = 0;
      const several = chains.length > 1;
      const found: { c: ChainScope; ci: number; i: number; r: IdentityRef }[] = [];
      chains.forEach((c, ci) => {
        // One chain: the table skips to the page. Several: each gives its first offset + limit, merged below.
        const got = byNameOrder ? c.readModel!.select(filter, order, -1) : several ? c.readModel!.select(filter, order, offset + limit) : c.readModel!.select(filter, order, limit, offset);
        total += got.total;
        got.refs.forEach((r, i) => found.push({ c, ci, i, r }));
      });
      // Each chain's rows come in order. Across chains they go by block time, as `interleave`
      // has them, with a chain's own order (and the chains' order) settling a tie.
      // Oldest first is newest first read backwards, ties and all, as the store's list is below.
      found.sort((a, b) => oldest ? (several ? a.r.time - b.r.time : 0) || b.ci - a.ci || a.i - b.i :
        (order === "stars" ? b.r.stars - a.r.stars : order === "starsAsc" ? a.r.stars - b.r.stars
          : order === "rating" || order === "ratingAsc" ? byRating(a.r, b.r)
          : order === "tokenId" ? (a.r.token < b.r.token ? -1 : a.r.token > b.r.token ? 1 : 0) : 0)
        || (several ? b.r.time - a.r.time : 0) || a.ci - b.ci || a.i - b.i);
      if (byNameOrder) found.sort((a, b) => (asc ? byName(a.r.name, b.r.name) : byName(b.r.name, a.r.name))); // stable: the order above settles a tie
      const items = (several || byNameOrder ? found.slice(offset, offset + limit) : found).flatMap(({ c, r }) => {
        const id = c.store.identity(r.ubid);
        return id ? [viewOf(c, id)] : [];
      });
      return { items, total, offset, limit };
    }
  }

  const rows = interleave(
    chains,
    (c) => {
      let ids = [...folded(c).identities.values()];
      if (standards) ids = ids.filter((i) => standards.has(STANDARD_NAMES[i.standard]));
      if (registrations) ids = ids.filter((i) => registrations.has(registrationOf(i)) || (registrations.has("claimed") && i.claimed));
      if (bound) ids = ids.filter((i) => i.boundAddress === bound);
      if (holder) ids = ids.filter((i) => i.boundAddress !== holder && c.views.holder(i) === holder);
      if (wallet) ids = ids.filter((i) => i.agentWallet === wallet);
      if (not) ids = ids.filter((i) => i.ubid !== not);
      if (t !== null) ids = ids.filter((i) => i.tokenId === t);
      if (from !== null || to !== null) ids = ids.filter((i) => {
        const order = registrations?.has("claimed")
          ? c.store.historyOf(i.ubid).find((h) => h.eventName === "CounterfactualAgentRegistered" && h.outcome === "applied")?.order
          : i.created;
        const time = order ? c.timeOf(order) : null;
        return time !== null && (from === null || time >= from) && (to === null || time < to);
      });
      if (q) ids = ids.filter((i) => (isHex(q) ? matchesHex(c.views, i, q) : matchesText(c.views, i, q)));
      return ids;
    },
    (i) => i.created,
  );
  if (oldest) rows.reverse();
  else if (sort === "stars") {
    const stars = new Map(chains.map((c) => [c, folded(c).starCounts()]));
    const of = (r: (typeof rows)[number]) => stars.get(r.c)!.get(r.row.ubid) ?? 0;
    rows.sort((a, b) => (asc ? of(a) - of(b) : of(b) - of(a))); // stable: equal counts keep newest first
  } else if (sort === "rating") {
    const rated = new Map(rows.map((r) => { const rep = r.c.store.reputation(r.row.ubid); return [r.row, { rating: rep.ratingAverage, raters: rep.ratings.length }]; }));
    rows.sort((a, b) => byRating(rated.get(a.row)!, rated.get(b.row)!));
  } else if (sort === "tokenId") {
    rows.sort((a, b) => (a.row.tokenId < b.row.tokenId ? -1 : a.row.tokenId > b.row.tokenId ? 1 : 0));
  } else if (sort === "name") {
    const named = new Map(rows.map((r) => [r.row, nameOf(r.c.views, r.row)]));
    rows.sort((a, b) => (asc ? byName(named.get(a.row)!, named.get(b.row)!) : byName(named.get(b.row)!, named.get(a.row)!)));
  }
  return { items: rows.slice(offset, offset + limit).map(({ c, row }) => viewOf(c, row)), total: rows.length, offset, limit };
}

export type SearchHit =
  | { kind: "address"; address: Address }
  | { kind: "identity"; identity: ChainIdentityView; note?: string; tone?: string };

const MAX_HITS = 8;

/**
 * The header search box: who is this? A full address leads with its own page; a hex prefix leads
 * with the pages of known addresses that start with it; then identities by UBID, bound address,
 * operating wallet, holder, ERC-8004 id, or name, on every chain. The note says why a hit matched
 * when the name alone wouldn't.
 */
export function search(chains: ChainScope[], raw: string): SearchHit[] {
  const q = raw.trim().toLowerCase();
  if (!q) return [];
  const addresses: SearchHit[] = [];
  const knownAddresses = new Set<string>();
  const addAddress = (a: string) => {
    if (knownAddresses.has(a)) return;
    knownAddresses.add(a);
    addresses.push({ kind: "address", address: a as Address });
  };
  const hits: SearchHit[] = [];
  const hex = isHex(q);
  if (isAddress(q)) addAddress(q);

  for (const c of chains) {
    const views = c.views;
    // From the tables: the few identities that can be hits, oldest first as the store has them,
    // instead of every identity looked at in turn. What each is noted as is worked out the same.
    const tables = c.readModel && (c.readModel.flush(), c.readModel.usable) ? c.readModel : null;
    const fromTable = (filter: Parameters<Tables["select"]>[0], take = MAX_HITS) => tables!.select(filter, "oldest", take).refs.flatMap((r) => c.store.identity(r.ubid) ?? []);
    const seen = new Set<Hex>();
    const add = (id: IdentityState, note?: string, tone?: string) => {
      if (seen.has(id.ubid) || hits.length >= MAX_HITS) return;
      seen.add(id.ubid);
      const hit: SearchHit = { kind: "identity", identity: viewOf(c, id) };
      if (note) hit.note = note;
      if (tone) hit.tone = tone;
      hits.push(hit);
    };
    const agentId = /^#?\d+$/.test(q) ? q.replace("#", "") : null;
    // Who can match the first pass: a 0x prefix of one of its addresses or its UBID, or an agent id starting with the number.
    const ids = !tables ? [...folded(c).identities.values()] : hex ? fromTable({ q }) : agentId ? fromTable({ agentPrefix: agentId }) : [];

    if (isAddress(q)) {
      // The reverse index, with the mutual-pointing verdict - not anything the wallet says about itself.
      const w = c.store.resolveWallet(q as Address);
      if (w?.self) add(w.self, "this address is the agent", "ok");
      else if (w?.identity) add(w.identity, w.verified ? "operating wallet, verified both ways" : "claims to operate this, not verified", w.verified ? "ok" : "warn");
    } else if (hex && q.length >= 4) {
      const known = new Set<string>();
      if (tables) for (const a of tables.addressesStarting(q, 3)) known.add(a);
      else for (const id of ids) for (const a of [id.boundAddress, views.holder(id), id.agentWallet]) if (a && a.startsWith(q)) known.add(a);
      for (const a of [...known].slice(0, 3)) if (knownAddresses.size < 3) addAddress(a);
    }

    for (const id of ids) {
      if (hex && id.ubid.startsWith(q)) add(id, "UBID");
      else if (hex && id.boundAddress.startsWith(q)) add(id, id.standard === Standard.ACCOUNT ? "this address is the agent" : "bound to this contract");
      else if (hex && id.agentWallet?.startsWith(q)) add(id, "operating wallet");
      else if (hex && views.holder(id)?.startsWith(q)) add(id, id.standard <= 4 ? "holds the token" : "controls it");
      else if (agentId) {
        const match = id.agentIds.find((a) => a.toString().startsWith(agentId));
        if (match !== undefined) add(id, `ERC-8004 #${match}`);
      }
    }
    // Twice the hits there is room for: up to that many of them may be ones the first pass already took.
    if (!hex) for (const id of tables ? fromTable({ q }, MAX_HITS * 2) : ids) if (matchesText(views, id, q)) add(id);
  }
  return [...addresses, ...hits];
}

/** One statement as the API shows it: the record, its type's name, its chain, and the identity it is about when known. */
export function attestationRow(c: ChainScope, a: AttestationRecord) {
  const target = c.store.identity(a.ubid);
  return { ...a, order: { ...a.order, timestamp: c.timeOf(a.order) }, revocation: a.revocation ? { ...a.revocation, order: { ...a.revocation.order, timestamp: c.timeOf(a.revocation.order) } } : null, chain: c.slug, typeName: ATTESTATION_TYPE_NAMES[a.attestationType], resolved: !!target, target: target ? viewOf(c, target) : null };
}

/** The statement classes where one live statement per attester stands and the latest wins (spec §6).
 *  A statement of these kinds that is not the latest is replaced, not wrong. */
const STATE_CLASSES = new Set([AttestationType.STAR, AttestationType.RATING, AttestationType.CONFIRM_ACCOUNT]);

/**
 * One statement in full: the row, the identity it is about, the later statement by the same
 * attester that replaced it if one did, and the fields its id was recomputed from when it was
 * indexed - the whole case for believing it. Null when the id is unknown on every chain (never
 * indexed, or dropped because its id did not match its fields).
 */
export function attestationView(chains: ChainScope[], id: Hex) {
  const key = id.toLowerCase() as Hex;
  const c = chains.find((x) => x.store.attestation(key));
  if (!c) return null;
  const store = c.store;
  const a = store.attestation(key)!;
  const live = STATE_CLASSES.has(a.attestationType) ? store.liveStateValue(a.ubid, a.attester, a.attestationType) : null;
  const supersededBy = live && live.attestationId !== a.attestationId && !a.revoked ? { attestationId: live.attestationId, order: { ...live.order, timestamp: c.timeOf(live.order) } } : null;
  return {
    ...attestationRow(c, a),
    supersededBy,
    preimage: {
      chainId: store.chainId,
      adapter: store.adapter,
      attester: a.attester,
      ubid: a.ubid,
      attestationType: a.attestationType,
      blockNumber: a.contractBlockNumber,
      variant: a.variant,
      data: a.data,
    },
  };
}

/** A page of statements, newest first, or oldest first with `dir=asc`. Filters: type (names), standard (of the identity; hides unresolved), attester, ubid. */
export function listAttestations(chains: ChainScope[], p: URLSearchParams) {
  const { limit, offset } = paging(p);
  const types = names(p, "type");
  const standards = names(p, "standard");
  const attester = p.get("attester")?.toLowerCase();
  const ubid = p.get("ubid")?.toLowerCase();
  const resolution = p.get("resolution") as "resolved" | "unresolved" | null;
  const from = p.has("from") ? Number(p.get("from")) : null;
  const to = p.has("to") ? Number(p.get("to")) : null;
  const oldest = p.get("dir") === "asc";

  // From the table where every chain keeps one, as the identities are (readmodel.ts). A date
  // range over statements about UBIDs nobody has registered goes by the first statement about each.
  const dated = from !== null || to !== null;
  if ((resolution === null || resolution === "resolved" || resolution === "unresolved") && chains.every((c) => c.readModel)) {
    for (const c of chains) c.readModel!.flush();
    if (chains.every((c) => c.readModel!.usable)) {
      const numbers = (wanted: Set<string> | null, all: Record<number, string>) => (wanted ? Object.entries(all).filter(([, name]) => wanted.has(name)).map(([n]) => Number(n)) : undefined);
      const filter = { types: numbers(types, ATTESTATION_TYPE_NAMES), standards: numbers(standards, STANDARD_NAMES), attester, ubid, resolution: resolution ?? undefined, from, to, byFirst: dated && resolution === "unresolved" };
      const several = chains.length > 1;
      let total = 0;
      const found: { c: ChainScope; ci: number; i: number; id: Hex; time: number }[] = [];
      chains.forEach((c, ci) => {
        const got = several ? c.readModel!.statements(filter, offset + limit, 0, oldest) : c.readModel!.statements(filter, limit, offset, oldest);
        total += got.total;
        got.refs.forEach((r, i) => found.push({ c, ci, i, id: r.attestationId, time: r.time }));
      });
      // Oldest first is newest first read backwards, ties and all.
      if (several) found.sort((a, b) => (oldest ? a.time - b.time || b.ci - a.ci : b.time - a.time || a.ci - b.ci) || a.i - b.i);
      const items = (several ? found.slice(offset, offset + limit) : found).flatMap(({ c, id }) => {
        const a = c.store.attestation(id);
        return a ? [attestationRow(c, a)] : [];
      });
      return { items, total, offset, limit };
    }
  }

  const rows = interleave(
    chains,
    (c) => {
      let rows = [...folded(c).attestations.values()];
      if (types) rows = rows.filter((a) => types.has(ATTESTATION_TYPE_NAMES[a.attestationType]));
      if (standards)
        rows = rows.filter((a) => {
          const id = c.store.identity(a.ubid);
          return !!id && standards.has(STANDARD_NAMES[id.standard]);
        });
      if (attester) rows = rows.filter((a) => a.attester === attester);
      if (ubid) rows = rows.filter((a) => a.ubid === ubid);
      if (resolution === "unresolved") rows = rows.filter((a) => !c.store.identity(a.ubid));
      if (resolution === "resolved") rows = rows.filter((a) => !!c.store.identity(a.ubid));
      if (from !== null || to !== null) {
        const first = new Map<Hex, OrderKey>();
        for (const a of folded(c).attestations.values()) {
          const old = first.get(a.ubid);
          if (!old || newestFirst(a.order, old) > 0) first.set(a.ubid, a.order);
        }
        rows = rows.filter((a) => {
          const time = c.timeOf(resolution === "unresolved" ? first.get(a.ubid)! : a.order);
          return time !== null && (from === null || time >= from) && (to === null || time < to);
        });
      }
      return rows;
    },
    (a) => a.order,
  );
  if (oldest) rows.reverse();
  return { items: rows.slice(offset, offset + limit).map(({ c, row }) => attestationRow(c, row)), total: rows.length, offset, limit };
}

/** Rows of each list on an address's answer: its first page. */
export const ADDRESS_PAGE = 25;

/**
 * Everything the registry knows about one address, on every chain: whether it is an agent, which
 * agent it operates and whether that link is verified both ways, and the first page of each thing
 * there can be any number of - what it holds or controls, the records that name it as their
 * wallet, the statements it has made - newest first, with how many there are in all. An address
 * can hold hundreds of bound tokens and make thousands of statements (one has made 10,000), so
 * the rest is paged where lists are paged:
 *
 *   holds       /api/identities?holder=<address>
 *   namedBy     /api/identities?wallet=<address>[&not=<the ubid it operates>]
 *   bound here  /api/identities?bound=<address>
 *   statements  /api/attestations?attester=<address>
 *
 * `chains` lists the chains it appears on; `self` and `operates` are the first chain's that has
 * one, and `byChain` has each.
 */
export function addressView(chains: ChainScope[], raw: string) {
  const a = raw.toLowerCase() as Address;
  const byChain = chains.map((c) => {
    const w = c.store.resolveWallet(a);
    const operatesId = w?.identity ?? null;
    let namedBy = 0, holds = 0, boundHere = 0;
    if (c.readModel && (c.readModel.flush(), c.readModel.usable)) {
      namedBy = c.readModel.count({ wallet: a, not: operatesId?.ubid });
      holds = c.readModel.count({ holder: a });
      boundHere = c.readModel.count({ bound: a, standards: Object.keys(STANDARD_NAMES).map(Number).filter((n) => n !== Standard.ACCOUNT) });
    } else for (const i of folded(c).identities.values()) {
      if (i.agentWallet === a && i.ubid !== operatesId?.ubid) namedBy++;
      if (i.boundAddress === a) {
        if (i.standard !== Standard.ACCOUNT) boundHere++;
      } else if (c.views.holder(i) === a) holds++;
    }
    return {
      chain: c.slug,
      self: w?.self ? viewOf(c, w.self) : null,
      operates: operatesId ? { identity: viewOf(c, operatesId), verified: w!.verified } : null,
      namedBy, holds, boundHere,
    };
  });
  const first = String(ADDRESS_PAGE);
  const operates = byChain.find((b) => b.operates)?.operates ?? null;
  const holds = listIdentities(chains, new URLSearchParams({ holder: a, limit: first }));
  const namedBy = listIdentities(chains, new URLSearchParams({ wallet: a, limit: first, ...(operates ? { not: operates.identity.ubid } : {}) }));
  const statements = listAttestations(chains, new URLSearchParams({ attester: a, limit: first }));
  const present = new Set(statements.items.map((s) => s.chain));
  if (statements.total > statements.items.length) for (const c of chains) {
    if (c.readModel?.usable ? c.readModel.statements({ attester: a }, 0).total > 0 : [...folded(c).attestations.values()].some((s) => s.attester === a)) present.add(c.slug);
  }
  for (const b of byChain) if (b.self || b.operates || b.namedBy || b.holds || b.boundHere) present.add(b.chain);
  return {
    address: a,
    chains: chains.map((c) => c.slug).filter((s) => present.has(s)),
    self: byChain.find((b) => b.self)?.self ?? null,
    operates,
    namedBy: namedBy.items,
    namedByTotal: namedBy.total,
    holds: holds.items,
    holdsTotal: holds.total,
    boundHereTotal: byChain.reduce((n, b) => n + b.boundHere, 0),
    statements: statements.items,
    statementsTotal: statements.total,
    byChain: byChain.filter((b) => present.has(b.chain)).map(({ chain, self, operates }) => ({ chain, self, operates })),
  };
}

/**
 * A collection: a token contract identities are bound to, on one chain. Its name and picture are
 * what the contract says about itself (contractURI, else name()), with its newest tokens'
 * pictures for a preview. Account-style bindings (an address, a contract's owner or admins) are
 * not collections: they are one identity each, and their address page says what they are.
 */
export interface CollectionRow {
  chain: string;
  address: Address;
  name: string;
  description: string | null;
  image: string | null;
  externalLink: string | null;
  /** The standard most of its identities are bound under. */
  standardName: string;
  identities: number;
  /** Identities with an ERC-8004 agent minted. */
  registered: number;
  /** The stars its identities have between them. */
  stars: number;
  /** Up to four of its newest tokens' pictures. */
  previews: string[];
  /** Its newest identity. */
  latest: OrderKey;
  /**
   * The list of all its tokens, bound or not (`/collection/<address>/tokens`): `listed`, `listing`
   * (first read under way), `unlisted` (its ids can't be enumerated) or `toobig`, with how many
   * are known. Null where no list is kept - not an ERC-721, or not looked at yet.
   */
  listing: { state: ListingState; tokens: number } | null;
}

const PREVIEWS = 4;
/**
 * How many of a collection's newest read cards its pictures are looked for in. It was all of
 * them until four different pictures turned up: a collection of nine thousand whose tokens share
 * a few pictures had every card read on every request, six seconds of it (31 Dec 2026).
 */
const PREVIEW_LOOK = 12;

/** Every collection on these chains, unsorted. One pass over the identities: cheap reads only (summary). */
function collections(chains: ChainScope[]): { c: ChainScope; row: CollectionRow }[] {
  const out: { c: ChainScope; row: CollectionRow }[] = [];
  for (const c of chains) {
    const groups = new Map<Address, IdentityState[]>();
    for (const id of folded(c).identities.values()) {
      if (ACCOUNT_STANDARDS.has(id.standard)) continue;
      const g = groups.get(id.boundAddress);
      if (g) g.push(id);
      else groups.set(id.boundAddress, [id]);
    }
    const stars = c.store.starCounts();
    for (const [address, ids] of groups) out.push({ c, row: collectionRow(c, address, ids, stars) });
  }
  return out;
}

function collectionRow(c: ChainScope, address: Address, ids: IdentityState[], stars: Map<Hex, number>): CollectionRow {
  const facts = c.views.advisories.contract(address);
  const newest = [...ids].sort((a, b) => newestFirst(a.created, b.created));
  const previews: string[] = [];
  let looked = 0;
  for (const id of newest) {
    const card = c.views.summary(id).card;
    if (!card) continue;
    if (card.image && !previews.includes(card.image)) previews.push(card.image);
    if (previews.length === PREVIEWS || ++looked === PREVIEW_LOOK) break;
  }
  const byStandard = new Map<number, number>();
  for (const id of ids) byStandard.set(id.standard, (byStandard.get(id.standard) ?? 0) + 1);
  const standard = [...byStandard].sort((a, b) => b[1] - a[1])[0][0];
  return {
    chain: c.slug,
    address,
    name: facts?.collection?.name ?? facts?.name ?? `${address.slice(0, 6)}…${address.slice(-4)}`,
    description: facts?.collection?.description ?? null,
    image: shownPicture(facts?.collection?.image ?? previews[0] ?? null),
    externalLink: facts?.collection?.externalLink ?? null,
    standardName: STANDARD_NAMES[standard],
    identities: ids.length,
    registered: ids.filter((i) => i.agentIds.length > 0).length,
    stars: ids.reduce((n, i) => n + (stars.get(i.ubid) ?? 0), 0),
    previews: previews.map((p) => shownPicture(p)!),
    latest: newest[0].created,
    listing: c.tokens?.listing(address) ?? null,
  };
}

const NOT_COLLECTIONS = [...ACCOUNT_STANDARDS];
const collectionName = (c: ChainScope, address: Address) => {
  const facts = c.views.advisories.contract(address);
  return facts?.collection?.name ?? facts?.name ?? `${address.slice(0, 6)}…${address.slice(-4)}`;
};

/** A collection's row from its line of the table: the same row `collectionRow` makes from the identities. */
function collectionFromTable(c: ChainScope, g: CollectionRef): CollectionRow {
  const facts = c.views.advisories.contract(g.address);
  // The newest tokens' pictures, from the newest few cards that have been read (PREVIEW_LOOK).
  const previews: string[] = [];
  for (const ubid of c.readModel!.newestWithCard(g.address, NOT_COLLECTIONS, PREVIEW_LOOK)) {
    const image = c.views.advisories.card(ubid)?.card?.image;
    if (image && !previews.includes(image)) previews.push(image);
    if (previews.length === PREVIEWS) break;
  }
  return {
    chain: c.slug,
    address: g.address,
    name: collectionName(c, g.address),
    description: facts?.collection?.description ?? null,
    image: shownPicture(facts?.collection?.image ?? previews[0] ?? null),
    externalLink: facts?.collection?.externalLink ?? null,
    standardName: STANDARD_NAMES[g.standard],
    identities: g.identities,
    registered: g.registered,
    stars: g.stars,
    previews: previews.map((p) => shownPicture(p)!),
    latest: g.latest,
    listing: c.tokens?.listing(g.address) ?? null,
  };
}

const tabled = (chains: ChainScope[]) => chains.every((c) => c.readModel && (c.readModel.flush(), c.readModel.usable));

/**
 * A page of collections, the biggest first (most identities; a tie goes to the one with the
 * newer identity). `sort=newest` puts the one with the newest identity first. `q` matches the
 * name or the address.
 */
export function listCollections(chains: ChainScope[], p: URLSearchParams): Page<CollectionRow> {
  const { limit, offset } = paging(p);
  const q = p.get("q")?.trim().toLowerCase();
  // From the table: one grouped query for what the list is filtered and ordered by, and a full
  // row (its pictures) for the collections on the page only.
  if (tabled(chains)) {
    let found = chains.flatMap((c) => c.readModel!.collections(NOT_COLLECTIONS).map((g) => ({ c, g, name: collectionName(c, g.address) })));
    if (q) found = found.filter(({ g, name }) => g.address.startsWith(q) || name.toLowerCase().includes(q));
    const newerOf = (a: (typeof found)[number], b: (typeof found)[number]) => (b.g.time ?? 0) - (a.g.time ?? 0) || newestFirst(a.g.latest, b.g.latest);
    found.sort(p.get("sort") === "newest" ? newerOf : (a, b) => b.g.identities - a.g.identities || newerOf(a, b));
    return { items: found.slice(offset, offset + limit).map(({ c, g }) => collectionFromTable(c, g)), total: found.length, offset, limit };
  }
  let rows = collections(chains);
  if (q) rows = rows.filter(({ row }) => row.address.startsWith(q) || row.name.toLowerCase().includes(q));
  const time = ({ c, row }: { c: ChainScope; row: CollectionRow }) => c.timeOf(row.latest) ?? 0;
  const newer = (a: (typeof rows)[number], b: (typeof rows)[number]) => time(b) - time(a) || newestFirst(a.row.latest, b.row.latest);
  rows.sort(p.get("sort") === "newest" ? newer : (a, b) => b.row.identities - a.row.identities || newer(a, b));
  return { items: rows.slice(offset, offset + limit).map(({ row }) => row), total: rows.length, offset, limit };
}

/** One contract as a collection, on each chain it is one on. Empty when it is nowhere. */
export function collectionView(chains: ChainScope[], raw: string): CollectionRow[] {
  const address = raw.toLowerCase() as Address;
  return chains.flatMap((c) => {
    if (c.readModel && (c.readModel.flush(), c.readModel.usable)) return c.readModel.collections(NOT_COLLECTIONS, address).map((g) => collectionFromTable(c, g));
    const ids = [...folded(c).identities.values()].filter((i) => i.boundAddress === address && !ACCOUNT_STANDARDS.has(i.standard));
    return ids.length ? [collectionRow(c, address, ids, c.store.starCounts(address))] : [];
  });
}

/** One token of a collection: who holds it, what it calls itself, and the record bound to it, if any. */
export interface CollectionTokenRow {
  chain: string;
  address: Address;
  tokenId: string;
  holder: Address;
  /** From the token's own metadata, read once a page has shown it; null until then. */
  name: string | null;
  image: string | null;
  /** The record bound to this token under ERC-721, or null: nobody has bound it yet. */
  identity: ChainIdentityView | null;
}

/**
 * A page of a collection's tokens, lowest id first, bound or not. `holder` keeps one address's
 * tokens, `bound` (yes, no) the ones with or without a record, `q` a token id or part of a name,
 * `sort=stars` the most starred first, then the other tokens with a record, then the unbound;
 * `sort=name` by name, the tokens whose name hasn't been read yet last.
 * The unbound tokens on the page are queued for their names and pictures (tokens.ts): the request
 * reads nothing, and a later one finds them.
 */
export function listCollectionTokens(c: ChainScope, raw: string, p: URLSearchParams): Page<CollectionTokenRow> & { listing: { state: ListingState; tokens: number } | null } {
  const { limit, offset } = paging(p);
  const address = raw.toLowerCase() as Address;
  const inv = c.tokens;
  const listing = inv?.listing(address) ?? null;
  if (!inv || !listing) return { items: [], total: 0, offset, limit, listing };
  // The agent bound to each token: what the list filters, searches and sorts by, and no more.
  // From the table's columns where there is one - the agents' whole records are read for the
  // page's tokens only (`record`), not for every agent in the collection on every request.
  let records: ReadonlyMap<bigint, BoundToken>;
  if (c.readModel && (c.readModel.flush(), c.readModel.usable)) {
    records = c.readModel.boundTokens(address, Standard.ERC721);
  } else {
    const folded = new Map<bigint, BoundToken>();
    records = folded;
    const stars = c.store.starCounts(address);
    for (const id of c.store.identitiesBoundTo(address)) if (id.standard === Standard.ERC721) {
      folded.set(id.tokenId, { ubid: id.ubid, tokenId: id.tokenId, agentIds: id.agentIds.map(String), text: c.views.searchText(id), name: nameOf(c.views, id), stars: stars.get(id.ubid) ?? 0 });
    }
  }
  const holder = p.get("holder")?.toLowerCase();
  const bound = p.get("bound");
  const q = p.get("q")?.trim().toLowerCase();
  const numeric = q && /^#?\d+$/.test(q) ? q.replace(/^#/, "") : null;
  let ids = inv.ids(address);
  if (holder) ids = ids.filter((t) => inv.token(address, t)!.holder === holder);
  if (bound === "yes" || bound === "no") ids = ids.filter((t) => records.has(t) === (bound === "yes"));
  if (q) ids = ids.filter((t) => {
    const record = records.get(t);
    if (numeric !== null) return t.toString() === numeric || !!record?.agentIds.includes(numeric);
    return !!inv.token(address, t)!.name?.toLowerCase().includes(q) || (!!record && record.text.includes(q));
  });
  if (p.get("sort") === "stars") {
    // A token with a record ranks above one without, even at no stars: -1 is "nothing to star".
    const of = (t: bigint) => records.get(t)?.stars ?? -1;
    ids = [...ids].sort((a, b) => of(b) - of(a)); // stable: equal counts stay in id order
  }
  if (p.get("sort") === "name") {
    // A record's name, else the token's own; a token whose metadata hasn't been read has none yet and trails, in id order.
    const named = new Map(ids.map((t) => { const r = records.get(t); return [t, r ? r.name : inv.token(address, t)!.name]; }));
    ids = [...ids].sort((a, b) => {
      const x = named.get(a), y = named.get(b);
      return x && y ? byName(x, y) : x ? -1 : y ? 1 : 0;
    });
  }
  const page = ids.slice(offset, offset + limit);
  inv.wantMetadata(address, page.filter((t) => !records.has(t)));
  return {
    items: page.map((t) => {
      const fact = inv.token(address, t)!;
      const bound = records.get(t);
      const record = bound ? c.store.identity(bound.ubid) : undefined;
      return { chain: c.slug, address, tokenId: t.toString(), holder: fact.holder, name: fact.name, image: shownPicture(fact.image), identity: record ? viewOf(c, record) : null };
    }),
    total: ids.length, offset, limit, listing,
  };
}

const ENS_STATES = ["ok", "stranded", "wrapped", "reminted", "expired"] as const;

/**
 * Every agent bound to an ENS name's token, a row a profile: the names somebody still controls
 * first, then the ones left behind (stranded, wrapped, re-minted, expired), each by name. What
 * the /ens page lists. A name with nothing bound to it isn't here.
 *
 * A page of them, narrowed by `state` (a comma list of states; none is every state), `version`
 * (1 or 2, the ENS the bound token is on), `q` (part of the name) and `names` (a comma list of
 * whole names: what the page asks to say which of a wallet's names have an agent). `total` is
 * how many matched; `counts` is of every agent with a name, whatever was asked for.
 */
export function ensAgents(all: ChainScope[], p = new URLSearchParams()) {
  const { limit, offset } = paging(p);
  const none = { ok: 0, orphaned: 0, stranded: 0, wrapped: 0, reminted: 0, expired: 0 };
  const chain = all.find((c) => c.ens);
  if (!chain?.ens) return { chain: null, items: [], total: 0, offset, limit, counts: none };
  const everyone = chain.ens.read.named().flatMap((r) =>
    listIdentities([chain], new URLSearchParams({ bound: r.contract, tokenId: r.tokenId, limit: "20" })).items.map((identity) => ({
      name: r.name!, version: r.version, state: r.state, current: r.current, identity,
    })),
  );
  // The sort is stable, so each half stays in name order.
  everyone.sort((a, b) => Number(a.state !== "ok") - Number(b.state !== "ok"));
  const counts = { ...none };
  for (const i of everyone) {
    counts[i.state]++;
    if (i.state !== "ok") counts.orphaned++;
  }
  const list = (key: string) => p.get(key)?.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean) ?? [];
  const states = list("state").filter((s) => (ENS_STATES as readonly string[]).includes(s));
  const version = p.get("version") === "1" ? 1 : p.get("version") === "2" ? 2 : null;
  const q = (p.get("q") ?? "").trim().toLowerCase();
  const names = p.has("names") ? new Set(list("names")) : null;
  const found = everyone.filter((i) =>
    (states.length === 0 || states.includes(i.state)) && (version === null || i.version === version) && (!q || i.name.includes(q)) && (!names || names.has(i.name)));
  return { chain: chain.slug, items: found.slice(offset, offset + limit), total: found.length, offset, limit, counts };
}
