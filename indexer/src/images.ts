import { withRpcPurpose } from "./rpc-budget.js";
import { BaseError, ContractFunctionRevertedError, ContractFunctionZeroDataError, type Address, type PublicClient } from "viem";
import { fetchContent, parseContentUri, proxyPath } from "./gateway.js";
import { safeFetch } from "./safefetch.js";
import type { IdentityState } from "./projection.js";
import { Standard } from "./ubid.js";

/**
 * A picture for an identity. Most controllers are NFTs, and an NFT usually has one: its
 * metadata's `image`. Registered agents may also carry one in their agent card (the JSON at
 * `agentURI`). Token image first, agent card second, nothing otherwise.
 *
 * Resolution touches the chain (tokenURI/uri) and then the open web (the metadata JSON), so only
 * the view worker calls it, and what it finds is kept in the advisory store (advisories.ts). A
 * request reads the stored card. `cardKey` says what a card was resolved from, so an edited
 * agent URI shows as a stale card without a read.
 */

const FETCH_TIMEOUT_MS = 6_000;
const MAX_JSON_BYTES = 1_000_000;

/** What a metadata document says about the thing: the token's card, or failing that the agent's. */
export interface Card {
  image: string | null;
  name: string | null;
  description: string | null;
  /** Which document it came from. */
  source: "token" | "agent";
  /** The `name` in the agent's own registration file, which can differ from the token's: what the
   *  agent is called, where the token's name is what the NFT is called. */
  agentName?: string | null;
  /** A registration file could not be read; retry without discarding known agent details. */
  agentMetadataPending?: boolean;
  /** How to reach the agent, from its registration file: web, A2A, MCP and the like. */
  services?: AgentService[];
  /** The file's own `active` and `x402Support`, where it says. */
  active?: boolean;
  x402Support?: boolean;
}

export interface AgentService {
  name: string;
  endpoint: string;
  version?: string;
}

const TOKEN_URI_ABI = [{ type: "function", name: "tokenURI", stateMutability: "view", inputs: [{ type: "uint256" }], outputs: [{ type: "string" }] }] as const;
const URI_ABI = [{ type: "function", name: "uri", stateMutability: "view", inputs: [{ type: "uint256" }], outputs: [{ type: "string" }] }] as const;

/**
 * Bumped when what a card holds changes (4: the registration file's services). A card an earlier
 * version stored is out of date, not wrong: it is still shown, and read again when its profile is
 * viewed or the slow backfill reaches it (views.ts) - a new version never sweeps the registry.
 */
export const CARD_VERSION = 4;

const recordPart = (id: IdentityState) => `${id.boundAddress}:${id.tokenId}:${id.standard}:${id.agentURI ?? ""}:${id.agentIds.at(-1) ?? ""}`;

/** What a card is resolved from, and the version that read it. A record whose key changed (a new
 *  agent URI, a newer version) has a card to read again. */
export function cardKey(id: IdentityState): string {
  return `${CARD_VERSION}:${recordPart(id)}`;
}

/** The stored key describes this record as it is now, whichever version read it (the shape is the
 *  same from 3 on): its stored URIs still hold, so reading it again needs no chain read. */
export function sameRecord(key: string, id: IdentityState): boolean {
  const colon = key.indexOf(":");
  return Number(key.slice(0, colon)) >= 3 && key.slice(colon + 1) === recordPart(id);
}

/** Read the card from the chain and the web, now. The view worker's call; never a request's.
 *  `registry` is the ERC-8004 registry the adapter mints on, for agents whose URI it never emitted. */
export interface CardSources {
  tokenUri?: string | null;
  agentUri?: string | null;
}
export async function resolveCard(client: PublicClient, id: IdentityState, registry?: Address | null, priority = false): Promise<Card | null> {
  return (await resolveCardDetails(client, id, registry, priority)).card;
}

/**
 * Did the contract answer, with a revert or with nothing? That is an answer: no holder, no URI.
 * Anything else - a rate limit, a timeout, a 5xx, our own request budget saying no - is the RPC
 * failing to ask, and says nothing about the token.
 */
export function contractAnswered(e: unknown): boolean {
  return e instanceof BaseError && e.walk((x) => x instanceof ContractFunctionRevertedError || x instanceof ContractFunctionZeroDataError) !== null;
}

/**
 * Successful URI lookups are persisted separately from the document. HTTP retries reuse them.
 * `complete` is false when the chain never answered a URI lookup, the token's or the registry's:
 * the card is then no reading at all, and the caller keeps what it had and tries again, instead
 * of storing "no picture" or "no name" for a day because the RPC (or the request budget) was busy
 * for a second. A document that couldn't be fetched is different: the URIs are known and kept,
 * the card is stored as pending, and the caller retries the fetch alone, with a backoff.
 */
export async function resolveCardDetails(client: PublicClient, id: IdentityState, registry?: Address | null, priority = false, cached?: CardSources): Promise<{ card: Card | null; sources: CardSources; complete: boolean }> {
  const tokenUri = cached && "tokenUri" in cached ? cached.tokenUri
    : await withRpcPurpose("token-uri", () => tokenMetadataUri(client, id)).catch((e) => (contractAnswered(e) ? null : undefined));
  const token = tokenUri ? await cardIn(tokenUri, "token", priority).catch(() => null) : null;
  // The registry: an address to ask; null when the adapter has none (an answer: no file); undefined
  // when the RPC didn't say (no answer - the card isn't complete and is read again).
  const agentUri = id.agentURI !== null ? id.agentURI : cached && "agentUri" in cached ? cached.agentUri
    : !id.agentIds.length ? null : registry === undefined ? undefined : registry === null ? null
    : await withRpcPurpose("agent-uri", () => registryUri(client, id, registry)).catch((e) => (contractAnswered(e) ? null : undefined));
  const agent = agentUri ? await cardIn(agentUri, "agent", priority).catch(() => null) : null;
  // The token's address is stored cut down where it is a whole document (compactSource); the registry's is shown, so it is kept as it is.
  const sources: CardSources = { ...(tokenUri !== undefined ? { tokenUri: tokenUri === null ? null : compactSource(tokenUri) } : {}), ...(agentUri !== undefined ? { agentUri } : {}) };
  const pending = !!(id.agentURI || id.agentIds.length) && !agent;
  const complete = tokenUri !== undefined && agentUri !== undefined;
  if (!token && !agent && !pending) return { card: null, sources, complete };
  return { sources, complete, card: {
    image: token?.image ?? agent?.image ?? null,
    name: token?.name ?? agent?.name ?? null,
    description: token?.description ?? agent?.description ?? null,
    source: token ? "token" : "agent",
    agentName: agent?.name ?? null,
    ...(agent?.services ? { services: agent.services } : {}),
    ...(agent?.active !== undefined ? { active: agent.active } : {}),
    ...(agent?.x402Support !== undefined ? { x402Support: agent.x402Support } : {}),
    ...(pending ? { agentMetadataPending: true } : {}),
  } };
}

/**
 * The agent's URI as the ERC-8004 registry has it. `register(..., agentURI)` hands the URI to the
 * registry, which says so in its own event; the adapter's AgentBound doesn't carry it, so a
 * minted agent's registration file is only on the registry until an AgentURISet. The newest
 * agent id is the one the binding points at now.
 */
async function registryUri(client: PublicClient, id: IdentityState, registry: Address | null): Promise<string | null> {
  const agentId = id.agentIds.at(-1);
  if (!registry || agentId === undefined) return null;
  const uri = (await client.readContract({ address: registry, abi: TOKEN_URI_ABI, functionName: "tokenURI", args: [agentId] })) as string;
  return uri || null;
}

/** Where a token's metadata lives, per standard. ERC-1155 URIs may carry a `{id}` slot that takes
 *  the id as 64 lowercase hex digits. ERC-6909's metadata extension mirrors ERC-721's tokenURI. */
async function tokenMetadataUri(client: PublicClient, id: IdentityState): Promise<string | null> {
  const address = id.boundAddress as Address;
  switch (id.standard) {
    case Standard.ERC721:
    case Standard.ERC6909:
    case Standard.ERC6909F:
      return (await client.readContract({ address, abi: TOKEN_URI_ABI, functionName: "tokenURI", args: [id.tokenId] })) as string;
    case Standard.ERC1155:
    case Standard.ERC1155F: {
      const raw = (await client.readContract({ address, abi: URI_ABI, functionName: "uri", args: [id.tokenId] })) as string;
      return raw.replace(/\{id\}/g, id.tokenId.toString(16).padStart(64, "0"));
    }
    default:
      return null;
  }
}

const MAX_SERVICES = 12;

/** Fetch a metadata document and read its card: image as something a browser can load, name
 *  and description as plain text, cut to sane lengths. Null when it holds none of the three. */
async function cardIn(uri: string, source: Card["source"], priority: boolean): Promise<Card | null> {
  const json = await readJson(uri, priority);
  if (!json || typeof json !== "object") return null;
  const doc = json as Record<string, unknown>;
  const str = (v: unknown, max: number) => (typeof v === "string" && v.trim().length > 0 ? v.trim().slice(0, max) : null);
  const candidate = [doc.image, doc.image_url, doc.imageUrl].find((v) => typeof v === "string" && v.length > 0) as string | undefined;
  const card: Card = {
    image: candidate ? toBrowserUrl(candidate) : null,
    name: str(doc.name, 80),
    description: str(doc.description, 600),
    source,
  };
  if (source === "agent") {
    // `services` is the registration file's list; earlier files called it `endpoints`.
    const list = [doc.services, doc.endpoints].find(Array.isArray) as unknown[] | undefined;
    const services = (list ?? []).flatMap((s): AgentService[] => {
      if (!s || typeof s !== "object") return [];
      const e = s as Record<string, unknown>;
      const name = str(e.name, 40), endpoint = str(e.endpoint, 300), version = str(e.version, 20);
      return name && endpoint ? [{ name, endpoint, ...(version ? { version } : {}) }] : [];
    }).slice(0, MAX_SERVICES);
    if (services.length) card.services = services;
    if (typeof doc.active === "boolean") card.active = doc.active;
    if (typeof doc.x402Support === "boolean") card.x402Support = doc.x402Support;
  }
  return card.image || card.name || card.description || card.services ? card : null;
}

/** A `data:` address longer than this is a whole document, and is stored cut down to what a card reads. */
const COMPACT_OVER = 4096;
/** What a token's card is read from (`cardIn`): the rest of a document is never looked at again. */
const KEPT = ["name", "description", "image", "image_url", "imageUrl"] as const;

/**
 * A token's metadata address, as it is stored for the next fetch. An address on the web is
 * itself. A `data:` one is the document, and where the contract makes its metadata on-chain the
 * document can be hundreds of kilobytes of things a card doesn't read (an animation, in one
 * collection, 280 KB a token: five thousand of them were two thirds of a 3 GB file). So a long one
 * is stored as the same document with only the fields a card reads - read again, it gives the
 * same card. One that can't be read as a document is kept as it is.
 */
export function compactSource(uri: string): string {
  if (uri.length <= COMPACT_OVER) return uri;
  const data = /^data:([^,]*),(.*)$/s.exec(uri);
  if (!data) return uri;
  try {
    const doc = JSON.parse(/;base64$/i.test(data[1]) ? Buffer.from(data[2], "base64").toString("utf8") : decodeURIComponent(data[2])) as unknown;
    if (!doc || typeof doc !== "object" || Array.isArray(doc)) return uri;
    const kept = Object.fromEntries(KEPT.flatMap((k) => (typeof (doc as Record<string, unknown>)[k] === "string" ? [[k, (doc as Record<string, unknown>)[k]]] : [])));
    const small = `data:application/json;base64,${Buffer.from(JSON.stringify(kept), "utf8").toString("base64")}`;
    return small.length < uri.length ? small : uri;
  } catch {
    return uri;
  }
}

export async function readJson(uri: string, priority = false): Promise<unknown> {
  const data = /^data:([^,]*),(.*)$/s.exec(uri);
  if (data) {
    const [, meta, payload] = data;
    const text = /;base64$/i.test(meta) ? Buffer.from(payload, "base64").toString("utf8") : decodeURIComponent(payload);
    return JSON.parse(text);
  }
  // Content-addressed documents come through the gateway module: its gateways, its cache.
  const content = parseContentUri(uri);
  if (content) {
    const got = await fetchContent(content.scheme, content.path, priority);
    if (!got || got.body.length > MAX_JSON_BYTES) return null;
    return JSON.parse(got.body.toString("utf8"));
  }
  const url = uri.trim();
  if (!/^https?:/.test(url)) return null;
  // A stranger's URL: public hosts only, and no more of the body than the limit (safefetch.ts).
  const got = await safeFetch(url, { timeoutMs: FETCH_TIMEOUT_MS, maxBytes: MAX_JSON_BYTES, accept: "application/json" });
  if (!got) return null;
  return JSON.parse(got.body.toString("utf8"));
}

/** What the browser loads: content-addressed images through our own /ipfs and /ar routes (see
 *  gateway.ts), http(s) and data: images as they are, anything else dropped. */
export function toBrowserUrl(uri: string): string | null {
  const proxied = proxyPath(uri);
  if (proxied) return proxied;
  const u = uri.trim();
  if (/^(https?:|data:image\/)/i.test(u)) return u;
  return null;
}
