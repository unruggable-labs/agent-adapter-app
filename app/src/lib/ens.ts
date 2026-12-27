import { labelhash, namehash, normalize, packetToBytes } from "viem/ens";
import { encodeFunctionData, parseAbi, toHex, type Address, type Hex } from "viem";
import { clientFor, type NetworkId } from "./chain";

/**
 * An ENS name as something to bind: which token stands for it, and under which standard.
 *
 * ENSv2 is live beside v1, and a name is in one or the other:
 *  - v2: the name is a token in a registry - the .eth registry for name.eth, the parent's own
 *    subregistry for a subname. Each is a single-owner ERC-1155 (it answers ownerOf), so it
 *    binds as ERC1155F. The token id is the labelhash with its low 32 bits replaced by a
 *    counter, and only the registry knows the current one (getTokenId). A transfer keeps the
 *    id; a change of roles on the name burns it and mints the next, and the old id has no owner.
 *  - v1: name.eth is an ERC-721 on the BaseRegistrar (id = labelhash), or, wrapped, an ERC-1155
 *    on the NameWrapper (id = namehash), as are wrapped subnames. An unwrapped subname is an
 *    entry in the old registry and no token at all. Migrating a v1 name to v2 sends its token
 *    to the Graveyard for good, so whatever was bound to it has no controller afterwards.
 *
 * Read from the chain, in the browser, like the wizard's other probes. ENS is on Ethereum only.
 */
export const ENS_CHAIN: NetworkId = "mainnet";
export const ENS_V2_ETH_REGISTRY = "0xf60aba43e1f7f3dab1186ff03b561401c9df85e2" as Address;
export const ENS_BASE_REGISTRAR = "0x57f1887a8bf19b14fc0df6fd9b2acc9af147ea85" as Address;
export const ENS_NAME_WRAPPER = "0xd4416b13d2b3a9abae7acd5d6c2bbdbe25686401" as Address;
export const ENS_V1_REGISTRY = "0x00000000000c2e074ec69a0dfb2997ba6c7d2e1e" as Address;
/** Where a v1 token goes when its name migrates to v2. Nothing comes back out. */
export const ENS_GRAVEYARD = "0xda021a2c1c2f99574d861ef8c6fa745851beb7f6" as Address;
const ZERO = "0x0000000000000000000000000000000000000000";

const v2RegistryAbi = parseAbi([
  "function getTokenId(uint256 anyId) view returns (uint256)",
  "function ownerOf(uint256 tokenId) view returns (address)",
  "function getSubregistry(string label) view returns (address)",
]);
const v1Abi = parseAbi([
  "function ownerOf(uint256 id) view returns (address)",
  "function nameExpires(uint256 id) view returns (uint256)",
  "function owner(bytes32 node) view returns (address)",
]);

export type EnsTarget =
  | { kind: "invalid"; reason: string }
  /** Nobody has it: never registered, or expired. */
  | { kind: "unregistered"; name: string; lapsed: boolean }
  /** Somebody has it, but there is no token to bind: an unwrapped v1 subname. */
  | { kind: "unbindable"; name: string }
  | { kind: "bindable"; name: string; version: 1 | 2; wrapped: boolean; contract: Address; tokenId: bigint; standard: 0 | 1 | 3; owner: Address };

/** A .eth name a wallet holds. `where` is null when there's no token behind it (an unwrapped v1 subname). */
export interface OwnedEnsName {
  name: string;
  where: "ENSv2" | "ENSv1" | "ENSv1, wrapped" | null;
}

const ENSWHOIS = "https://api.enswhois.com";
/** enswhois gives 25 names a page and an unnamed caller 5 requests a minute, so four pages is the most we ask. */
const OWNED_PAGES = 4;

/**
 * The .eth names a wallet holds, from enswhois, for the wizard to offer. It is a list to pick
 * from and nothing more: the picked name is looked up on the chain like a typed one
 * (resolveEnsName), so a stale row can't bind the wrong token. Throws when enswhois can't be
 * asked; the wizard falls back to typing.
 */
const owned = new Map<string, Promise<{ names: OwnedEnsName[]; more: boolean }>>();

/** Asked once a wallet a page load (enswhois counts every request); a failure is forgotten, so it can be asked again. */
export function ownedEnsNames(owner: Address): Promise<{ names: OwnedEnsName[]; more: boolean }> {
  const key = owner.toLowerCase();
  let asked = owned.get(key);
  if (!asked) {
    asked = askOwnedEnsNames(owner);
    owned.set(key, asked);
    asked.catch(() => owned.delete(key));
  }
  return asked;
}

async function askOwnedEnsNames(owner: Address): Promise<{ names: OwnedEnsName[]; more: boolean }> {
  type Row = { name: string | null; registry?: string; ownership?: { is_wrapped?: boolean } };
  const rows: Row[] = [];
  let more = false;
  for (let page = 1; page <= OWNED_PAGES; page++) {
    const res = await fetch(`${ENSWHOIS}/address/${owner.toLowerCase()}/domains?page=${page}&include_expired=false`, { signal: AbortSignal.timeout(10_000) });
    if (!res.ok) throw new Error(`enswhois answered ${res.status}`);
    const json = (await res.json()) as { results?: Row[]; total?: number; page_size?: number };
    rows.push(...(json.results ?? []));
    const left = (json.total ?? 0) > page * (json.page_size ?? 25);
    if (!left || !json.results?.length) break;
    more = page === OWNED_PAGES;
  }
  const names = new Map<string, OwnedEnsName>();
  for (const r of rows) {
    const name = r.name?.toLowerCase();
    if (!name || !name.endsWith(".eth") || names.has(name)) continue;
    const where = r.registry === "ensv2" ? "ENSv2" : r.ownership?.is_wrapped ? "ENSv1, wrapped" : name.split(".").length === 2 ? "ENSv1" : null;
    names.set(name, { name, where });
  }
  // The ones that can be bound first, then by name.
  return { names: [...names.values()].sort((a, b) => Number(!a.where) - Number(!b.where) || a.name.localeCompare(b.name)), more };
}

/** The ENS app's page for a name: where it is registered, renewed, migrated and wrapped. */
export function ensAppUrl(name: string): string {
  return `https://app.ens.domains/${encodeURIComponent(name)}`;
}

/** What someone typed, as a normalised .eth name. A bare label gets .eth. */
export function parseEnsName(input: string): { name: string } | { reason: string } {
  const typed = input.trim();
  if (!typed) return { reason: "Type a name." };
  let name: string;
  try {
    name = normalize(typed.includes(".") ? typed : `${typed}.eth`);
  } catch {
    return { reason: "That isn't a valid ENS name." };
  }
  const labels = name.split(".");
  if (labels.some((l) => l.length === 0)) return { reason: "That isn't a valid ENS name." };
  if (labels[labels.length - 1] !== "eth" || labels.length < 2) return { reason: "Only .eth names can be bound." };
  return { name };
}

function real(a: Address | null | undefined): Address | null {
  return a && a !== ZERO ? (a.toLowerCase() as Address) : null;
}

export async function resolveEnsName(input: string): Promise<EnsTarget> {
  const parsed = parseEnsName(input);
  if ("reason" in parsed) return { kind: "invalid", reason: parsed.reason };
  const { name } = parsed;
  const client = clientFor(ENS_CHAIN);
  // A read that reverts is an answer here (no such token), so it reads as null. A read that
  // could not be made is not an answer: it throws, and the caller says the lookup failed.
  const read = async <T,>(address: Address, abi: typeof v2RegistryAbi | typeof v1Abi, functionName: string, args: unknown[]): Promise<T | null> => {
    try {
      return (await client.readContract({ address, abi: abi as never, functionName: functionName as never, args: args as never })) as T;
    } catch (err) {
      if (/revert|returned no data/i.test(String((err as { shortMessage?: string })?.shortMessage ?? err))) return null;
      throw err;
    }
  };

  const labels = name.split(".").slice(0, -1); // without "eth", leftmost first
  const leaf = labels[0];
  const leafHash = BigInt(labelhash(leaf));

  // v2: walk down from the .eth registry to the registry the name's own token is in.
  let registry: Address | null = ENS_V2_ETH_REGISTRY;
  for (let i = labels.length - 1; i > 0 && registry; i--) {
    registry = real(await read<Address>(registry, v2RegistryAbi, "getSubregistry", [labels[i]]));
  }
  if (registry) {
    const tokenId = await read<bigint>(registry, v2RegistryAbi, "getTokenId", [leafHash]);
    const owner = tokenId === null ? null : real(await read<Address>(registry, v2RegistryAbi, "ownerOf", [tokenId]));
    if (tokenId !== null && owner) return { kind: "bindable", name, version: 2, wrapped: false, contract: registry, tokenId, standard: 3, owner };
    // Its parent is a v2 name, so a v1 entry for it (if one is left over) is not the name any more.
    if (labels.length > 1) return { kind: "unregistered", name, lapsed: false };
  }

  // v1.
  const node = BigInt(namehash(name));
  const wrappedOwner = real(await read<Address>(ENS_NAME_WRAPPER, v1Abi, "ownerOf", [node]));
  if (labels.length > 1) {
    if (wrappedOwner) return { kind: "bindable", name, version: 1, wrapped: true, contract: ENS_NAME_WRAPPER, tokenId: node, standard: 1, owner: wrappedOwner };
    const entry = real(await read<Address>(ENS_V1_REGISTRY, v1Abi, "owner", [namehash(name)]));
    return entry ? { kind: "unbindable", name } : { kind: "unregistered", name, lapsed: false };
  }
  const registrant = real(await read<Address>(ENS_BASE_REGISTRAR, v1Abi, "ownerOf", [leafHash]));
  if (registrant === ENS_NAME_WRAPPER) {
    return wrappedOwner
      ? { kind: "bindable", name, version: 1, wrapped: true, contract: ENS_NAME_WRAPPER, tokenId: node, standard: 1, owner: wrappedOwner }
      : { kind: "unregistered", name, lapsed: true };
  }
  // In the Graveyard with no owner in v2: it migrated and has since lapsed there.
  if (registrant === ENS_GRAVEYARD) return { kind: "unregistered", name, lapsed: true };
  if (registrant) return { kind: "bindable", name, version: 1, wrapped: false, contract: ENS_BASE_REGISTRAR, tokenId: leafHash, standard: 0, owner: registrant };
  // The registrar's ownerOf reverts from the moment a name expires, grace period included.
  const expires = await read<bigint>(ENS_BASE_REGISTRAR, v1Abi, "nameExpires", [leafHash]);
  return { kind: "unregistered", name, lapsed: !!expires && expires > 0n };
}

/** Where a name's manifest is served: what a registration's agent URI points at. Keyed by the token, as the binding is. */
export function ensManifestUrl(contract: Address, tokenId: bigint): string {
  return `https://adapterscan.com/api/manifest/${contract.toLowerCase()}/${tokenId}`;
}

// ---------------------------------------------------------------------------------- records

/**
 * The text records that describe an agent, and how they are written.
 *
 * ENSIP-5 for the profile (display, description, avatar), ENSIP-26 for what agents read
 * (agent-context, agent-endpoint[protocol]), ENSIP-25 for the name saying "that agent is mine"
 * (agent-registration[registry][agentId] = "1"). The manifest served for the name is built from
 * these (indexer/src/ens.ts), so writing them is how an ENS-bound agent's card is edited.
 *
 * A name's records live in its resolver, and v1 and v2 resolvers take writes differently:
 *  - v1 (the PublicResolver and its like): setText(bytes32 node, key, value), found through the
 *    old registry's resolver(node).
 *  - v2 (PermissionedResolver, one per owner): setText(bytes name, key, value), the name
 *    DNS-encoded, found through the name's registry's getResolver(label).
 * Both batch with multicall(bytes[]). Whether a resolver takes a write from this wallet is
 * decided by simulating it, as everywhere else.
 */
export const ENS_RECORD_FIELDS = [
  { id: "display", key: "display", label: "Display name", hint: "The name with your choice of capitals, like MyAgent.eth. It has to be the same name.", long: false },
  { id: "description", key: "description", label: "Description", hint: "What the agent is, for people.", long: true },
  { id: "avatar", key: "avatar", label: "Picture", hint: "A link to an image: https://, ipfs:// or an NFT.", long: false },
  { id: "context", key: "agent-context", label: "Context for other agents", hint: "What another agent should know before talking to this one.", long: true },
  { id: "mcp", key: "agent-endpoint[mcp]", label: "MCP endpoint", hint: "https://…", long: false },
  { id: "a2a", key: "agent-endpoint[a2a]", label: "A2A endpoint", hint: "https://…", long: false },
  { id: "web", key: "agent-endpoint[web]", label: "Website", hint: "https://…", long: false },
] as const;
export type EnsRecordId = (typeof ENS_RECORD_FIELDS)[number]["id"];
export type EnsRecordValues = Record<EnsRecordId, string>;

/** The ERC-8004 IdentityRegistry on Ethereum, as an ERC-7930 address: version 1, eip155, chain 1, 20 bytes. */
const IDENTITY_REGISTRY_7930 = "0x000100000101148004a169fb4a3325136eb29fa0ceb6d2e539a432";
/** The ENSIP-25 key under which a name confirms an agent as its own. Any value counts; "1" is the recommended one. */
export function ensip25Key(agentId: string | bigint): string {
  return `agent-registration[${IDENTITY_REGISTRY_7930}][${agentId}]`;
}

const v1ResolverAbi = parseAbi([
  "function setText(bytes32 node, string key, string value)",
  "function multicall(bytes[] data) returns (bytes[])",
]);
const v2ResolverAbi = parseAbi([
  "function setText(bytes name, string key, string value)",
  "function multicall(bytes[] calls) returns (bytes[])",
]);
const resolverOfAbi = parseAbi([
  "function resolver(bytes32 node) view returns (address)",
  "function getResolver(string label) view returns (address)",
]);

export interface EnsNameRef {
  name: string;
  version: 1 | 2;
  /** v2: the registry the name's token is in. Unused for v1. */
  registry: Address;
}

/** Where the name's records are written. Null when the name has no resolver set. */
export async function ensResolverOf(ref: EnsNameRef): Promise<Address | null> {
  const client = clientFor(ENS_CHAIN);
  const found = ref.version === 2
    ? await client.readContract({ address: ref.registry, abi: resolverOfAbi, functionName: "getResolver", args: [ref.name.split(".")[0]] })
    : await client.readContract({ address: ENS_V1_REGISTRY, abi: resolverOfAbi, functionName: "resolver", args: [namehash(ref.name)] });
  return real(found);
}

/** The name's records as they resolve now, plus whether it has confirmed `agentId`. Unset reads as "". */
export async function readEnsRecords(name: string, agentId: string | null): Promise<{ values: EnsRecordValues; verified: boolean }> {
  const client = clientFor(ENS_CHAIN);
  const text = (key: string) => client.getEnsText({ name, key }).then((v) => v ?? "");
  const [values, claim] = await Promise.all([
    Promise.all(ENS_RECORD_FIELDS.map((f) => text(f.key))),
    agentId ? text(ensip25Key(agentId)) : "",
  ]);
  return { values: Object.fromEntries(ENS_RECORD_FIELDS.map((f, i) => [f.id, values[i]])) as EnsRecordValues, verified: claim !== "" };
}

/** ENSIP-5: a display record only counts when it is the name itself, differently capitalised. */
export function validEnsDisplay(value: string, name: string): boolean {
  return value === "" || value.toLowerCase() === name.toLowerCase();
}

/** One call that writes `records` (key, value; "" clears) to the name's resolver: what sendTx is given. */
export function ensRecordsCall(ref: EnsNameRef, records: [string, string][]): { abi: typeof v1ResolverAbi | typeof v2ResolverAbi; functionName: "setText" | "multicall"; args: unknown[] } {
  const abi = ref.version === 2 ? v2ResolverAbi : v1ResolverAbi;
  const subject = ref.version === 2 ? toHex(packetToBytes(ref.name)) : namehash(ref.name);
  if (records.length === 1) return { abi, functionName: "setText", args: [subject, ...records[0]] };
  const calls = records.map(([key, value]) => encodeFunctionData({ abi: abi as typeof v1ResolverAbi, functionName: "setText", args: [subject as Hex, key, value] }));
  return { abi, functionName: "multicall", args: [calls] };
}
