import type { DatabaseSync } from "node:sqlite";
import { concat, decodeAbiParameters, decodeFunctionResult, encodeFunctionData, keccak256, parseAbi, toHex, type Address, type Hex, type PublicClient } from "viem";
import { labelhash, namehash, normalize, packetToBytes } from "viem/ens";
import { contractAnswered } from "./images.js";
import { Kept, statement } from "./statements.js";

/**
 * ENS names as controllers.
 *
 * An agent can be bound to the token that stands for an ENS name, so it goes where the name
 * goes. ens8004.xyz registered agents that way, and this is what it did, moved here: which name
 * a bound token is, whether anyone still controls it, and the agent's manifest - the JSON an
 * ENS-bound agent's URI points at, built from the name's own text records.
 *
 * The tokens, on Ethereum only:
 *  - v1: name.eth is an ERC-721 on the BaseRegistrar (id = labelhash); wrapped, it and its
 *    subnames are ERC-1155s on the NameWrapper (id = namehash).
 *  - v2: a name is a token in a registry - the .eth registry, or its parent's own subregistry -
 *    a single-owner ERC-1155 whose id is the labelhash with the low 32 bits replaced by a counter.
 *
 * How a bound token stops being anyone's (`state`), which the adapter can't undo - there is no
 * rebind, so the way back is a new registration on the name's current token:
 *  - stranded: a v1 name migrated to v2, and its v1 token went to the Graveyard for good;
 *  - wrapped: a v1 name was wrapped after it was bound, so its ERC-721 is held by the NameWrapper;
 *  - reminted: roles on a v2 name changed, which burns its token and mints the next id;
 *  - expired: the name lapsed, and ownerOf answers nobody (on v1, with nobody holding it on v2 either).
 *
 * All of it is read by a worker (EnsWorker) and kept in the chain's file (EnsStore); the API
 * answers from the file (SqlEns). No request reads the chain. A name costs one batched call a
 * round: its state, the name's current token and its records together.
 */

export const ENS_CHAIN_ID = 1n;
export const ENS_V2_ETH_REGISTRY = "0xf60aba43e1f7f3dab1186ff03b561401c9df85e2" as Address;
export const ENS_BASE_REGISTRAR = "0x57f1887a8bf19b14fc0df6fd9b2acc9af147ea85" as Address;
export const ENS_NAME_WRAPPER = "0xd4416b13d2b3a9abae7acd5d6c2bbdbe25686401" as Address;
export const ENS_GRAVEYARD = "0xda021a2c1c2f99574d861ef8c6fa745851beb7f6" as Address;
const LABEL_STORE = "0x31e5e081fe38d15b3e8214ba5cb08dc4708b70ba" as Address;
const UNIVERSAL_RESOLVER = "0xeeeeeeee14d718c2b47d9923deab1335e144eeee" as Address;
const ETH_NODE = "0x93cdeb708b7545dc668eb9280176169d1c33cfd8ed6f04690a0bcc88a93fc4ae" as Hex;
const ZERO = "0x0000000000000000000000000000000000000000";
const ENSWHOIS = "https://api.enswhois.com";

export type EnsState = "ok" | "stranded" | "wrapped" | "reminted" | "expired";

/** The token that stands for a name right now, and who owns it. */
export interface EnsToken {
  contract: Address;
  tokenId: string;
  /** IERC8217.Standard: 0 ERC721 (BaseRegistrar), 1 ERC1155 (NameWrapper), 3 ERC1155F (a v2 registry). */
  standard: number;
  owner: Address;
}

export interface AgentManifest {
  schemaVersion?: string;
  name: string;
  description?: string;
  image?: string;
  active: boolean;
  binding?: { type: "ens"; name: string };
  services: { name: string; endpoint: string; version?: string }[];
}

/** What is known about one ENS token something is (or may be) bound to. */
export interface EnsRecord {
  contract: Address;
  tokenId: string;
  /** Null until the token has been traced back to a name; a token no name is known for stays null. */
  name: string | null;
  version: 1 | 2;
  state: EnsState;
  /** The name's current token: this one while `state` is ok, the one to re-register on otherwise. Null when nobody owns the name. */
  current: EnsToken | null;
  /** Who ownerOf said holds the bound token when this was read; null for nobody. */
  holder: Address | null;
  manifest: AgentManifest | null;
  at: number;
}

export interface EnsRead {
  byToken(contract: Address, tokenId: bigint | string): EnsRecord | null;
  /** Every token read for a name: the one it is on now, and any it left behind. */
  byName(name: string): EnsRecord[];
  /** Every token a name is known for, by name. What the list of ENS agents is made from. */
  named(): EnsRecord[];
  /** Whether a contract's tokens are ENS names: the two v1 contracts, the .eth registry, a subregistry the worker has verified. */
  isEns(contract: Address): boolean;
}

const V1 = new Set<string>([ENS_BASE_REGISTRAR, ENS_NAME_WRAPPER]);
const keyOf = (contract: string, tokenId: bigint | string) => `${contract.toLowerCase()}:${tokenId}`;

/** What an identity's view says about its name: the record without the manifest, which has its own endpoint. */
export function ensViewOf(ens: EnsRead | undefined, contract: Address, tokenId: bigint) {
  if (!ens || !ens.isEns(contract)) return null;
  const r = ens.byToken(contract, tokenId);
  return r ? { name: r.name, version: r.version, state: r.state, current: r.current, at: r.at } : null;
}

// ------------------------------------------------------------------------------- manifest

/** The text records a manifest is built from, in the order they are read. ENSIP-5 for the profile, ENSIP-26 for the agent's. */
export const MANIFEST_KEYS = ["display", "name", "description", "avatar", "agent-context", "agent-endpoint[a2a]", "agent-endpoint[mcp]", "agent-endpoint[web]", "agent-active"] as const;
type ManifestKey = (typeof MANIFEST_KEYS)[number];

/**
 * The manifest for a name, from its records: the shape ens8004.xyz served at
 * /api/manifest/<tokenContract>/<tokenId>, which registered agents' URIs still point at. Same
 * keys, same order, same rules - `display` only counts when it is the name itself differently
 * capitalised (ENSIP-5), and the description prefers agent-context.
 */
export function manifestFrom(name: string, records: Partial<Record<ManifestKey, string>>): AgentManifest {
  const get = (k: ManifestKey) => records[k] || undefined;
  const services: AgentManifest["services"] = [];
  for (const [label, key] of [["A2A", "agent-endpoint[a2a]"], ["MCP", "agent-endpoint[mcp]"], ["WEB", "agent-endpoint[web]"]] as const) {
    const endpoint = get(key);
    if (endpoint) services.push({ name: label, endpoint, version: "v1" });
  }
  const display = get("display");
  return {
    schemaVersion: "0.1",
    name: (display && display.toLowerCase() === name.toLowerCase() ? display : undefined) ?? get("name") ?? name,
    description: get("agent-context") ?? get("description"),
    image: get("avatar"),
    active: get("agent-active") !== "false",
    binding: { type: "ens", name },
    services,
  };
}

// ---------------------------------------------------------------------------------- store

const SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS ens_names (token TEXT PRIMARY KEY, name TEXT, row TEXT NOT NULL, at INTEGER NOT NULL) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS ens_names_name ON ens_names (name);
  CREATE TABLE IF NOT EXISTS ens_registries (address TEXT PRIMARY KEY, name TEXT, at INTEGER NOT NULL) WITHOUT ROWID;
`;

/** The ENS rows read from the chain's file. Nothing here writes. */
export class SqlEns implements EnsRead {
  private readonly rows: Kept<string, EnsRecord | null>;
  private readonly names: Kept<string, EnsRecord[]>;
  private readonly registries: Kept<string, boolean>;
  private there: boolean;

  constructor(private readonly db: DatabaseSync) {
    this.rows = new Kept(db, 5_000);
    this.names = new Kept(db, 1_000);
    this.registries = new Kept(db, 1_000);
    this.there = this.tables();
  }

  /** The tables are the worker's to make: a file it hasn't reached yet has none, and that reads as "nothing known". */
  private tables(): boolean {
    return !!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'ens_names'").get();
  }

  private ready(): boolean {
    return this.there || (this.there = this.tables());
  }

  byToken(contract: Address, tokenId: bigint | string): EnsRecord | null {
    if (!this.ready()) return null;
    const key = keyOf(contract, tokenId);
    return this.rows.get(key, () => {
      const r = statement(this.db, "SELECT row FROM ens_names WHERE token = ?").get(key) as { row: string } | undefined;
      return r ? (JSON.parse(r.row) as EnsRecord) : null;
    });
  }

  byName(name: string): EnsRecord[] {
    if (!this.ready()) return [];
    return this.names.get(name, () => (statement(this.db, "SELECT row FROM ens_names WHERE name = ? ORDER BY at DESC").all(name) as { row: string }[]).map((r) => JSON.parse(r.row) as EnsRecord));
  }

  named(): EnsRecord[] {
    if (!this.ready()) return [];
    return this.names.get("", () => (statement(this.db, "SELECT row FROM ens_names WHERE name IS NOT NULL ORDER BY name, token").all() as { row: string }[]).map((r) => JSON.parse(r.row) as EnsRecord));
  }

  isEns(contract: Address): boolean {
    const a = contract.toLowerCase();
    if (V1.has(a) || a === ENS_V2_ETH_REGISTRY) return true;
    if (!this.ready()) return false;
    return this.registries.get(a, () => !!(statement(this.db, "SELECT name FROM ens_registries WHERE address = ?").get(a) as { name: string | null } | undefined)?.name);
  }
}

/** The ENS rows, written by the worker: in the chain's file where there is one, in memory where there isn't (tests, the demo). */
export class EnsStore implements EnsRead {
  private readonly rows = new Map<string, EnsRecord>();
  /** A registry's own name ("eth", "nick.eth"), or null for a contract that was probed and isn't one. */
  private readonly registries = new Map<string, { name: string | null; at: number }>([[ENS_V2_ETH_REGISTRY, { name: "eth", at: 0 }]]);

  constructor(private readonly db: DatabaseSync | null = null) {
    if (!db) return;
    db.exec(SCHEMA_SQL);
    for (const r of db.prepare("SELECT token, row FROM ens_names").all() as { token: string; row: string }[]) this.rows.set(r.token, JSON.parse(r.row) as EnsRecord);
    for (const r of db.prepare("SELECT address, name, at FROM ens_registries").all() as { address: string; name: string | null; at: number }[]) this.registries.set(r.address, { name: r.name, at: r.at });
  }

  byToken(contract: Address, tokenId: bigint | string): EnsRecord | null {
    return this.rows.get(keyOf(contract, tokenId)) ?? null;
  }

  byName(name: string): EnsRecord[] {
    return [...this.rows.values()].filter((r) => r.name === name).sort((a, b) => b.at - a.at);
  }

  named(): EnsRecord[] {
    return [...this.rows.entries()].filter(([, r]) => r.name).sort(([ka, a], [kb, b]) => (a.name! < b.name! ? -1 : a.name! > b.name! ? 1 : ka < kb ? -1 : 1)).map(([, r]) => r);
  }

  isEns(contract: Address): boolean {
    const a = contract.toLowerCase();
    return V1.has(a) || !!this.registries.get(a)?.name;
  }

  registry(contract: Address): { name: string | null; at: number } | null {
    return this.registries.get(contract.toLowerCase()) ?? null;
  }

  put(record: EnsRecord): void {
    const key = keyOf(record.contract, record.tokenId);
    this.rows.set(key, record);
    this.db?.prepare("INSERT OR REPLACE INTO ens_names (token, name, row, at) VALUES (?, ?, ?, ?)").run(key, record.name, JSON.stringify(record), record.at);
  }

  putRegistry(contract: Address, name: string | null, at: number): void {
    this.registries.set(contract.toLowerCase(), { name, at });
    this.db?.prepare("INSERT OR REPLACE INTO ens_registries (address, name, at) VALUES (?, ?, ?)").run(contract.toLowerCase(), name, at);
  }
}

// ---------------------------------------------------------------------------------- chain

const registryAbi = parseAbi([
  "function ownerOf(uint256 tokenId) view returns (address)",
  "function getTokenId(uint256 anyId) view returns (uint256)",
  "function findOwner(string label) view returns (address)",
  "function findTokenId(string label) view returns (uint256)",
  "function getSubregistry(string label) view returns (address)",
  "function getParent() view returns (address, string)",
  "function getLabel(uint256 anyId) view returns (string)",
]);
const resolverAbi = parseAbi([
  "function resolve(bytes name, bytes data) view returns (bytes, address)",
  "function text(bytes32 node, string key) view returns (string)",
  "function multicall(bytes[] data) view returns (bytes[])",
]);

interface Call {
  address: Address;
  functionName: string;
  args: readonly unknown[];
  abi?: typeof registryAbi | typeof resolverAbi;
}
/**
 * A call's answer: its value; `null` where the contract answered with a revert; OFFCHAIN where
 * that revert was a resolver sending the caller elsewhere (EIP-3668), which a batch can't
 * follow; `undefined` where it couldn't be asked.
 */
type Answer = unknown | null | undefined;
export const OFFCHAIN = Symbol("an off-chain lookup");

/** What the worker asks of the outside: the chain (batched), and enswhois for the one thing the chain can't say. */
export interface EnsSource {
  /** Every call in one request. */
  calls(calls: Call[]): Promise<Answer[]>;
  /** The name whose namehash this is, from enswhois: a v1 token id is a hash, and hashes don't reverse. Null: not known. Throws when it can't be asked. */
  nameOfNode(node: Hex): Promise<string | null>;
  /** enswhois said our key is wrong, and is being asked without it. */
  keyRejected?: () => boolean;
  /** A name's records one by one, following an off-chain resolver's lookups, for the names whose records can't be read in the batch. */
  texts(name: string, keys: readonly string[]): Promise<(string | null)[]>;
}

/**
 * enswhois, asked with our key. A key it says is wrong (401, 403) must not stop the asking: the
 * same question goes again without one, at the five a minute anyone gets, and `keyRejected` says
 * so for the health endpoint. The key is tried again every ten minutes, in case it was put right.
 */
export class Enswhois {
  private rejectedAt: number | null = null;
  constructor(
    private readonly apiKey: string | undefined = process.env.ENSWHOIS_API_KEY,
    private readonly ask: typeof fetch = fetch,
    private readonly now: () => number = Date.now,
  ) {}

  get keyRejected(): boolean {
    return this.rejectedAt !== null;
  }

  /** Whether the next question goes with a key that works, as far as we know. */
  get keyed(): boolean {
    return !!this.apiKey && !this.keyRejected;
  }

  async get(path: string): Promise<Response> {
    const go = (key?: string) => this.ask(`${ENSWHOIS}${path}`, { headers: key ? { "x-api-key": key } : {}, signal: AbortSignal.timeout(10_000) });
    if (!this.apiKey || (this.rejectedAt !== null && this.now() - this.rejectedAt < 10 * 60_000)) return go();
    const res = await go(this.apiKey);
    if (res.status !== 401 && res.status !== 403) {
      this.rejectedAt = null;
      return res;
    }
    this.rejectedAt = this.now();
    return go();
  }
}

export function ensSourceFor(client: PublicClient, enswhois = new Enswhois()): EnsSource {
  return {
    keyRejected: () => enswhois.keyRejected,
    async calls(calls) {
      if (calls.length === 0) return [];
      const results = await client.multicall({ contracts: calls.map((c) => ({ abi: registryAbi, ...c })) as never, allowFailure: true, batchSize: 0 });
      return (results as { status: string; result?: unknown; error?: unknown }[]).map((r) =>
        r.status === "success" ? r.result : !contractAnswered(r.error) ? undefined : /0x556f1830|OffchainLookup/.test(String((r.error as Error)?.message)) ? OFFCHAIN : null);
    },
    async nameOfNode(node) {
      const res = await enswhois.get(`/lookup-namehash/${node}`);
      if (res.status === 404) return null;
      if (!res.ok) throw new Error(`enswhois answered ${res.status}`);
      return ((await res.json()) as { name?: string | null }).name ?? null;
    },
    texts: (name, keys) => Promise.all(keys.map((key) => client.getEnsText({ name, key }).catch(() => null))),
  };
}

/** A read the RPC didn't answer: nothing is stored, and the row is tried again next round. */
class Unread extends Error {}

const real = (a: unknown): Address | null => (typeof a === "string" && a !== ZERO ? (a.toLowerCase() as Address) : null);
const idOfLabel = (label: string) => BigInt(labelhash(label));
/** A v2 token id names a label by its labelhash, all but the low 32 bits. */
const sameLabel = (tokenId: bigint, label: string) => tokenId >> 32n === idOfLabel(label) >> 32n;

export interface EnsWorkerOptions {
  now?: () => number;
  /** A row older than this is read again: how late a change made elsewhere to a name's records can show. */
  staleMs?: number;
  /** A token no name was found for is asked about again after this long. */
  namelessMs?: number;
  /** Rows a round reads at most: each is one or two requests of the enrichment allowance. */
  perRound?: number;
  log?: (line: string) => void;
  /** A token's manifest or state changed: whatever shows it (a card read from the manifest's URL) is out of date. */
  changed?: (contract: Address, tokenId: bigint) => void;
}

export class EnsWorker {
  private readonly now: () => number;
  private readonly staleMs: number;
  private readonly namelessMs: number;
  private readonly perRound: number;
  /** Tokens to read ahead of their turn: asked for by a request, or seen to have changed hands. */
  private readonly wanted = new Set<string>();
  /** The last round left tokens unread. Unknown at the start, so yes. */
  private behind = true;
  /** How asking enswhois has gone lately, for the health endpoint. */
  readonly enswhois = { lastOkAt: null as number | null, failures: 0, error: null as string | null, keyRejected: false };

  constructor(
    private readonly store: EnsStore,
    private readonly source: EnsSource,
    private readonly opts: EnsWorkerOptions = {},
  ) {
    this.now = opts.now ?? Date.now;
    this.staleMs = opts.staleMs ?? 12 * 3_600_000;
    this.namelessMs = opts.namelessMs ?? 3_600_000;
    this.perRound = opts.perRound ?? 3;
  }

  /**
   * There are tokens to read. The runtime keeps a little of the minute's enrichment allowance back
   * while this is so: the card worker takes whatever the minute has left, and took all of it.
   */
  get waiting(): boolean {
    return this.behind || this.wanted.size > 0;
  }

  /** Read this token now, not at its next turn. Only tokens of ENS contracts are taken. */
  want(contract: Address, tokenId: bigint | string): void {
    if (/^\d{1,78}$/.test(String(tokenId)) && this.store.isEns(contract)) this.wanted.add(keyOf(contract, tokenId));
  }

  /** Read every token known for this name now: its records were just written. */
  wantName(name: string): void {
    for (const r of this.store.byName(name)) this.wanted.add(keyOf(r.contract, r.tokenId));
  }

  /**
   * One round. `bound` is what identities are bound to (their contract, token id and standard) with
   * a way to ask who holds each as far as the holder worker has read: tokens of ENS contracts get
   * a row, and a row whose holder has since changed is read again. Returns how many rows it read.
   * With `canRead` false it reads nothing and only works out whether there is anything to read.
   */
  async round(bound: Iterable<{ contract: Address; tokenId: bigint; standard: number; holder?: () => { holder: Address | null; at: number } | null }>, canRead = true): Promise<number> {
    const due: string[] = [];
    const late: [string, number][] = [];
    let probe: Address | null = null;
    const seen = new Set<string>();
    const now = this.now();
    for (const b of bound) {
      const contract = b.contract.toLowerCase() as Address;
      if (!this.store.isEns(contract)) {
        // A single-owner ERC-1155 we haven't looked at could be a name's subregistry: one is looked at per round.
        const known = this.store.registry(contract);
        if (b.standard === 3 && !probe && (!known || now - known.at > 24 * 3_600_000)) probe = contract;
        continue;
      }
      const key = keyOf(contract, b.tokenId);
      if (seen.has(key)) continue;
      seen.add(key);
      const row = this.store.byToken(contract, b.tokenId);
      if (!row) due.push(key);
      // The holder worker has read a different holder since: the token moved, lapsed or came back.
      else if (heldBy(b.holder, row)) due.push(key);
      else if (now - row.at > (row.name ? this.staleMs : this.namelessMs)) late.push([key, row.at]);
    }
    late.sort((a, b) => a[1] - b[1]);
    const all = [...new Set([...this.wanted, ...due, ...late.map(([k]) => k)])];
    if (!canRead) {
      this.behind = all.length > 0;
      return 0;
    }
    if (probe) await this.probe(probe).catch((e) => this.fail(`${probe}`, e));
    const take = all.slice(0, this.perRound);
    let read = 0;
    for (const key of take) {
      const [contract, tokenId] = key.split(":") as [Address, string];
      try {
        await this.read(contract, BigInt(tokenId));
        read++;
        this.wanted.delete(key);
      } catch (e) {
        this.fail(key, e);
        this.wanted.delete(key); // still due if it has no row; asked for again if someone still wants it
        // The RPC is not answering: the rest of the round would spend requests finding that out again.
        if (e instanceof Unread) break;
      }
    }
    this.behind = all.length > read;
    return read;
  }

  private fail(what: string, e: unknown): void {
    this.opts.log?.(`ENS: ${what} not read, trying again later: ${e instanceof Error ? e.message.split("\n")[0] : String(e)}`);
  }

  private async ask(calls: Call[]): Promise<Answer[]> {
    const answers = await this.source.calls(calls);
    if (answers.length !== calls.length) throw new Unread("the batch came back short");
    return answers;
  }

  /**
   * Is this contract a name's subregistry? It says who its parent is and under which label; it is
   * believed only when a registry already known to be ENS's says the same of it. Anyone can deploy
   * a contract that claims to be nick.eth's registry.
   */
  private async probe(contract: Address, depth = 0): Promise<string | null> {
    const had = this.store.registry(contract);
    if (had?.name) return had.name;
    const now = this.now();
    const [parentOf] = await this.ask([{ address: contract, functionName: "getParent", args: [] }]);
    if (parentOf === undefined) throw new Unread("the RPC didn't answer");
    const parent = real((parentOf as [Address, string] | null)?.[0]);
    const label = (parentOf as [Address, string] | null)?.[1] ?? "";
    let name: string | null = null;
    if (parent && label && depth < 6) {
      const parentName = parent === ENS_V2_ETH_REGISTRY ? "eth" : await this.probe(parent, depth + 1);
      if (parentName) {
        const [child] = await this.ask([{ address: parent, functionName: "getSubregistry", args: [label] }]);
        if (child === undefined) throw new Unread("the RPC didn't answer");
        if (real(child) === contract.toLowerCase()) name = `${label}.${parentName}`;
      }
    }
    this.store.putRegistry(contract, name, now);
    return name;
  }

  /** The name a token stands for. Null when it can't be traced to one. */
  private async nameOf(contract: Address, tokenId: bigint): Promise<string | null> {
    let name: string | null;
    if (V1.has(contract)) {
      const node = contract === ENS_NAME_WRAPPER ? toHex(tokenId, { size: 32 }) : keccak256(concat([ETH_NODE, toHex(tokenId, { size: 32 })]));
      try {
        name = await this.source.nameOfNode(node);
        Object.assign(this.enswhois, { lastOkAt: this.now(), failures: 0, error: null, keyRejected: this.source.keyRejected?.() ?? false });
      } catch (e) {
        this.enswhois.failures++;
        this.enswhois.error = e instanceof Error ? e.message.split("\n")[0] : String(e);
        throw new Error(`enswhois: ${this.enswhois.error}`);
      }
      // Believed only if it hashes back to the token.
      if (name && safeNamehash(name) !== node) name = null;
    } else {
      const parent = this.store.registry(contract)?.name;
      const [label] = await this.ask([{ address: LABEL_STORE, functionName: "getLabel", args: [tokenId] }]);
      if (label === undefined) throw new Unread("the RPC didn't answer");
      name = parent && typeof label === "string" && label && sameLabel(tokenId, label) ? `${label}.${parent}` : null;
    }
    if (!name) return null;
    try {
      return normalize(name) === name ? name : null;
    } catch {
      return null;
    }
  }

  private async read(contract: Address, tokenId: bigint): Promise<void> {
    const had = this.store.byToken(contract, tokenId);
    const version: 1 | 2 = V1.has(contract) ? 1 : 2;
    const name = had?.name ?? (await this.nameOf(contract, tokenId));
    const labels = name ? name.split(".").slice(0, -1) : [];
    const leaf = labels[0];
    const node = name ? (namehash(name) as Hex) : null;

    // One batch: who holds the bound token, and (with a name) the name's token now and its records.
    const calls: Call[] = [{ address: contract, functionName: "ownerOf", args: [tokenId] }];
    const at: Record<string, number> = { holder: 0 };
    const add = (as: string, call: Call) => { at[as] = calls.push(call) - 1; };
    if (version === 2) add("currentId", { address: contract, functionName: "getTokenId", args: [tokenId] });
    if (name && node) {
      const texts = MANIFEST_KEYS.map((key) => encodeFunctionData({ abi: resolverAbi, functionName: "text", args: [node, key] }));
      add("records", { address: UNIVERSAL_RESOLVER, abi: resolverAbi, functionName: "resolve", args: [toHex(packetToBytes(name)), encodeFunctionData({ abi: resolverAbi, functionName: "multicall", args: [texts] })] });
      add("wrapped", { address: ENS_NAME_WRAPPER, functionName: "ownerOf", args: [BigInt(node)] });
      // The registry the name's v2 token would be in: the .eth registry for name.eth, the bound contract itself for a v2 subname.
      const registry = labels.length === 1 ? ENS_V2_ETH_REGISTRY : version === 2 ? contract : null;
      if (registry) {
        add("v2owner", { address: registry, functionName: "findOwner", args: [leaf] });
        add("v2id", { address: registry, functionName: "findTokenId", args: [leaf] });
      }
      if (labels.length === 1) add("registrant", { address: ENS_BASE_REGISTRAR, functionName: "ownerOf", args: [idOfLabel(leaf)] });
    }
    const answers = await this.ask(calls);
    if (answers.some((a) => a === undefined)) throw new Unread("the RPC didn't answer");
    const get = (as: string): Answer => (as in at ? answers[at[as]] : null);

    const holder = real(get("holder"));
    const currentId = get("currentId") as bigint | null;
    // A v1 token nobody holds is not by itself a lapsed name. A migrated name is renewed on v2
    // only, so its v1 expiry passes and then v1 answers nobody for it (the registrar for a token
    // in the Graveyard, the wrapper for its own) though the name is alive on v2. A v1 token with
    // no holder whose name has a v2 owner is stranded; it is expired only when v2 has nobody either.
    const onV2 = version === 1 && labels.length === 1 && !!real(get("v2owner"));
    const state: EnsState =
      version === 2
        ? currentId !== null && currentId !== tokenId ? "reminted" : holder ? "ok" : "expired"
        : !holder ? (onV2 ? "stranded" : "expired") : holder === ENS_GRAVEYARD ? "stranded" : contract === ENS_BASE_REGISTRAR && holder === ENS_NAME_WRAPPER ? "wrapped" : "ok";

    let current: EnsToken | null = null;
    if (state === "ok") current = { contract, tokenId: tokenId.toString(), standard: version === 2 ? 3 : contract === ENS_BASE_REGISTRAR ? 0 : 1, owner: holder! };
    else if (name && node) {
      const v2owner = real(get("v2owner"));
      const wrappedOwner = real(get("wrapped"));
      const registrant = real(get("registrant"));
      const registry = labels.length === 1 ? ENS_V2_ETH_REGISTRY : contract;
      if (v2owner && typeof get("v2id") === "bigint") current = { contract: registry, tokenId: (get("v2id") as bigint).toString(), standard: 3, owner: v2owner };
      else if (wrappedOwner) current = { contract: ENS_NAME_WRAPPER, tokenId: BigInt(node).toString(), standard: 1, owner: wrappedOwner };
      else if (registrant && registrant !== ENS_GRAVEYARD && registrant !== ENS_NAME_WRAPPER) current = { contract: ENS_BASE_REGISTRAR, tokenId: idOfLabel(leaf).toString(), standard: 0, owner: registrant };
      // A wrapped v1 subname left behind by its parent's migration: its v2 token, if it has one, is in the parent's subregistry.
      else if (version === 1 && labels.length > 1) current = await this.subnameInV2(labels);
    }

    let manifest: AgentManifest | null = null;
    if (name) {
      // No resolver, or one that reverts: the name has no records, and its manifest is its name.
      const values = get("records") === OFFCHAIN ? await this.source.texts(name, MANIFEST_KEYS) : decodeTexts(get("records"));
      manifest = manifestFrom(name, Object.fromEntries(MANIFEST_KEYS.map((k, i) => [k, values?.[i] ?? ""])));
    }

    const record: EnsRecord = { contract, tokenId: tokenId.toString(), name, version, state, current, holder, manifest, at: this.now() };
    const changed = !had || had.state !== state || JSON.stringify(had.manifest) !== JSON.stringify(manifest);
    this.store.put(record);
    if (changed) this.opts.changed?.(contract, tokenId);
  }

  /** Walk the v2 registries down to a subname's own, and say who has it there. */
  private async subnameInV2(labels: string[]): Promise<EnsToken | null> {
    let registry: Address | null = ENS_V2_ETH_REGISTRY;
    for (let i = labels.length - 1; i > 0 && registry; i--) {
      const [sub] = await this.ask([{ address: registry, functionName: "getSubregistry", args: [labels[i]] }]);
      if (sub === undefined) throw new Unread("the RPC didn't answer");
      registry = real(sub);
    }
    if (!registry) return null;
    const [owner, id] = await this.ask([
      { address: registry, functionName: "findOwner", args: [labels[0]] },
      { address: registry, functionName: "findTokenId", args: [labels[0]] },
    ]);
    if (owner === undefined || id === undefined) throw new Unread("the RPC didn't answer");
    return real(owner) && typeof id === "bigint" ? { contract: registry, tokenId: id.toString(), standard: 3, owner: real(owner)! } : null;
  }
}

/** Whether the holder worker's reading is newer than the row and names someone else. */
function heldBy(holder: (() => { holder: Address | null; at: number } | null) | undefined, row: EnsRecord): boolean {
  const h = holder?.();
  return !!h && h.at > row.at && h.holder !== row.holder;
}

function safeNamehash(name: string): Hex | null {
  try {
    return namehash(normalize(name)) as Hex;
  } catch {
    return null;
  }
}

/** The texts out of the resolver's batched answer; null when there is no answer to decode. A record that didn't decode is unset. */
function decodeTexts(answer: Answer): (string | null)[] | null {
  if (!Array.isArray(answer) || typeof answer[0] !== "string") return null;
  try {
    const parts = decodeFunctionResult({ abi: resolverAbi, functionName: "multicall", data: answer[0] as Hex }) as readonly Hex[];
    return parts.map((p) => {
      try {
        return (decodeAbiParameters([{ type: "string" }], p)[0] as string) || null;
      } catch {
        return null;
      }
    });
  } catch {
    return null;
  }
}
