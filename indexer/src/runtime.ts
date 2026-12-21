import { withRpcWorkload, type RpcBudget, type RpcWorkload } from "./rpc-budget.js";
import type { Address, PublicClient } from "viem";
import { AdvisoryStore } from "./advisories.js";
import type { EventLog } from "./eventlog.js";
import type { Ingester } from "./ingest.js";
import type { OrderKey, ProjectionStore } from "./projection.js";
import { ViewCache } from "./views.js";
import { TokenInventory } from "./tokens.js";
import { CollectionWatcher } from "./watch.js";
import { followHolders, ReadModel } from "./readmodel.js";
import { reportStatus, Requests, requestsFile, takeRequests } from "./reader.js";
import { DatabaseSync } from "node:sqlite";

/**
 * One chain, running: its event log and fold, the poller that keeps it synced, the view worker
 * and the collection watcher. A server serves a list of these (server.ts) - one for a chain's own
 * site, several for the multichain explorer - and the code is the same either way.
 *
 * Each chain fails on its own. Its first sync runs after the server is up, so a chain backfilling
 * from its cutover doesn't keep the others off the air; a chain whose RPC stops answering stops
 * advancing and says so in its status, while the rest carry on. A backfill the RPC returned short
 * (see verifyBackfill) re-indexes that chain in place rather than taking the process down.
 */

export interface ChainInfo {
  /** The name in URLs and the API: robinhood, base, mainnet, sepolia, local. */
  slug: string;
  /** The name people read: "Robinhood Chain". */
  label: string;
  /** The public hostname of this chain's own site, if it has one. A request for it sees only this chain. */
  host?: string;
  testnet?: boolean;
}

export interface ChainStatus {
  /** syncing: the first sync hasn't finished. live: polling. stalled: no good poll for a while. */
  state: "syncing" | "live" | "stalled" | "paused";
  /** The newest block folded in. */
  syncedTo: string | null;
  /** The chain's head when it was last asked. */
  head: string | null;
  /** When a poll last succeeded, unix ms. */
  lastSyncAt: number | null;
  error: string | null;
  /** The collection watcher's record: when a scan last finished, and how many have failed in a row since. */
  watcher?: LoopHealth;
  rpcBudget?: ReturnType<RpcBudget["snapshot"]>;
  enrichmentMode?: "off" | "events" | "bulk";
}

export interface RuntimeOptions extends ChainInfo {
  offline?: boolean;
  enrichmentMode?: "off" | "events" | "bulk";
  /** Out-of-date cards read again per hour in `events` mode (views.ts backfillPerHour); 0 is off. */
  cardBackfillPerHour?: number;
  /** Read every record's holder again, once per label (views.ts rereadAllHolders). Unset: never. */
  rereadHolders?: string;
  timestampBackfill?: boolean;
  beforeSync?: () => Promise<void>;
  rpcBudget?: () => ReturnType<RpcBudget["snapshot"]>;
  store: ProjectionStore;
  client: PublicClient;
  adapter: Address;
  ingester?: Ingester;
  log?: EventLog;
  pollMs?: number;
  /** How often the bound contracts are scanned (watch.ts). */
  watchMs?: number;
  /** The cutover block, for the full-range recount after the first sync. Omit to skip it. */
  verifyFrom?: bigint;
  /** How often the token lists get a stretch of work (tokens.ts), and how many RPC calls a stretch may make. */
  tokensMs?: number;
  tokenCalls?: number;
}

export interface LoopHealth {
  lastOkAt: number | null;
  failures: number;
  error: string | null;
}

/** A first sync still going after this long is a problem someone should hear about. */
const SYNC_GRACE_MS = 15 * 60_000;
/** This many watcher scans failed in a row (half an hour of rounds) is one too. */
const WATCH_FAILURES = 6;

/** Rows of the read model checked against the store each minute. */
const RECONCILE_ROWS = 500;

/** A poll this many intervals overdue makes the chain "stalled". */
const STALL_POLLS = 5;

export class ChainRuntime implements ChainInfo {
  readonly slug: string;
  readonly label: string;
  readonly host?: string;
  readonly testnet: boolean;
  readonly store: ProjectionStore;
  readonly client: PublicClient;
  readonly adapter: Address;
  readonly ingester?: Ingester;
  readonly log?: EventLog;
  readonly advisories: AdvisoryStore;
  readonly views: ViewCache;
  readonly watcher?: CollectionWatcher;
  /** Every token of the collections records are bound to (tokens.ts), for the collection page's unbound tokens. */
  readonly tokens: TokenInventory;
  /** The identities as a table in the chain's file, for lists (readmodel.ts). Only where there is a file. */
  readonly readModel?: ReadModel;
  readonly pollMs: number;
  private readonly tokensMs: number;
  private readonly tokenCalls: number;
  private readonly watchMs: number;
  private readonly verifyFrom?: bigint;
  private state: ChainStatus["state"] = "syncing";
  private head: bigint | null = null;
  private lastSyncAt: number | null = null;
  private error: string | null = null;
  private dating = false;
  private readonly bootedAt = Date.now();
  private readonly watch: LoopHealth = { lastOkAt: null, failures: 0, error: null };
  private stopped = true;
  private checked = false;
  private readonly enrichmentMode: "off" | "events" | "bulk";
  private readonly timestampBackfill: boolean;
  private readonly beforeSync?: () => Promise<void>;
  private readonly offline: boolean;
  private readonly rpcBudget?: RuntimeOptions["rpcBudget"];
  private timers: ReturnType<typeof setInterval>[] = [];

  constructor(o: RuntimeOptions) {
    this.offline = o.offline ?? false;
    this.enrichmentMode = o.enrichmentMode ?? "off";
    this.timestampBackfill = o.timestampBackfill ?? false;
    this.beforeSync = o.beforeSync;
    this.rpcBudget = o.rpcBudget;
    this.slug = o.slug;
    this.label = o.label;
    this.host = o.host;
    this.testnet = o.testnet ?? false;
    this.store = o.store;
    this.client = o.client;
    this.adapter = o.adapter;
    this.ingester = o.ingester;
    this.log = o.log;
    this.pollMs = o.pollMs ?? 60_000;
    this.watchMs = o.watchMs ?? 5 * 60_000;
    this.verifyFrom = o.verifyFrom;
    // Chain facts around each identity are read by this worker, never on a request, and kept in the
    // network's SQLite file beside the event log so a restart starts warm.
    this.advisories = new AdvisoryStore(o.log?.connection ?? null);
    this.views = new ViewCache(o.store, o.client, { ...(this.enrichmentMode === "events" ? { eventOnly: true, batch: 10, concurrency: 1, gapMs: 1000, backfillPerHour: o.cardBackfillPerHour ?? 0 } : {}), canReadRpc: () => this.enrichmentMode !== "off" && this.canReadRpc("enrichment"), rpcRoom: () => this.rpcRoom("enrichment"), log: (line) => this.say(line) }, this.advisories);
    if (o.log?.connection) {
      const log = o.log;
      this.readModel = new ReadModel(log.connection, o.store, (id) => this.views.holder(id), (order) => this.timeOf(order), this.views,
        // The events, not the checkpoint: the checkpoint moves with every poll, and a stamp of it
        // made every start find "another log" and build the tables again.
        () => log.tip(), (line) => this.say(line));
      followHolders(this.advisories, this.readModel);
      this.readModel.ready();
      // The backstop: a few hundred rows a minute checked against the store, so a change nothing
      // reported is found within the hour and said in the log.
      // For a process that serves this chain from its file (reader.ts): how the indexing is going,
      // written every few seconds, and what it asked to have read, taken every second.
      const onDisk = log.path !== ":memory:";
      const requests = onDisk ? new Requests(new DatabaseSync(requestsFile(log.path))) : null;
      const report = () => { try { if (onDisk) reportStatus(log.path, this.status(), this.problems()); } catch (e) { this.say(`Status: not written: ${firstLine(e)}`); } };
      report();
      setInterval(report, 5_000).unref?.();
      setInterval(() => {
        if (!requests || this.enrichmentMode === "off" || this.stopped) return;
        try {
          takeRequests(requests, {
            card: (ubid) => { const id = this.store.identities.get(ubid); if (id) this.views.requestCardRefresh(id); },
            tokens: (address, ids) => this.tokens.wantMetadata(address, ids),
          });
        } catch (e) {
          this.say(`Requests: not taken: ${firstLine(e)}`);
        }
      }, 1_000).unref?.();
      // The rows follow the events within a second. A request used to bring them up to date as it
      // read; a process that serves from the file (reader.ts) asks nothing of this one, so it is done here.
      setInterval(() => { try { this.readModel!.flush(); } catch (e) { this.say(`Read model: not written: ${firstLine(e)}`); } }, 1_000).unref?.();
      const check = setInterval(() => { try { this.readModel!.reconcile(RECONCILE_ROWS); this.readModel!.reconcileStatements(RECONCILE_ROWS); } catch (e) { this.say(`Read model: check failed: ${firstLine(e)}`); } }, 60_000);
      check.unref?.();
    }
    this.tokensMs = o.tokensMs ?? 30_000;
    // Three calls a round is six a minute: under half of a 12-a-minute enrichment allowance, so cards still get read.
    this.tokenCalls = o.tokenCalls ?? 3;
    this.tokens = new TokenInventory(o.store, o.client, o.log?.connection ?? null, { canReadRpc: () => this.enrichmentMode !== "off" && this.canReadRpc("enrichment"), log: (line) => this.say(line) });
    if (o.ingester) this.watcher = new CollectionWatcher(o.store, o.client, this.advisories, {
      log: (line) => this.say(line),
      onTransfer: (address, tokenId, to) => this.tokens.transfer(address, tokenId, to),
      onGap: () => this.tokens.gap(),
      wantsAll: (address) => { const state = this.tokens.listing(address)?.state; return state === "listed" || state === "listing"; },
    });
    if (o.rereadHolders && this.enrichmentMode !== "off") this.views.rereadAllHolders(o.rereadHolders);
    if (this.offline) this.state = "paused";
    else if (!o.ingester) this.state = "live"; // a store fed by someone else (tests): nothing to sync
  }

  /** The chain's SQLite file, where it has one. */
  get db() {
    return this.log?.connection;
  }

  get chainId(): bigint {
    return this.store.chainId;
  }

  /** When a block was made, unix seconds: what orders records across chains, whose block numbers don't compare. */
  timeOf(order: OrderKey): number | null {
    return this.log?.blockTimestamp(order.blockNumber) ?? null;
  }

  status(): ChainStatus {
    const overdue = this.lastSyncAt !== null && Date.now() - this.lastSyncAt > this.pollMs * STALL_POLLS;
    return {
      state: this.offline || (this.rpcBudget && (this.rpcBudget().expired || this.rpcBudget().workloads.ingestion.remaining === 0)) ? "paused" : this.state === "live" && overdue ? "stalled" : this.state,
      rpcBudget: this.rpcBudget?.(),
      enrichmentMode: this.enrichmentMode,
      syncedTo: this.ingester ? (this.ingester.next - 1n).toString() : null,
      head: this.head?.toString() ?? null,
      lastSyncAt: this.lastSyncAt,
      error: this.error,
      ...(this.watcher && this.enrichmentMode !== "off" ? { watcher: { ...this.watch } } : {}),
    };
  }

  /**
   * What is wrong with this chain, in plain lines; empty when nothing is. The health endpoint's
   * answer (server.ts), so a monitor hears it before a visitor does. A chain switched off on
   * purpose (offline) is not a problem; one whose request allowance ran out is.
   */
  problems(now = Date.now()): string[] {
    if (this.offline) return [];
    const out: string[] = [];
    const s = this.status();
    const minutes = (ms: number) => Math.round(ms / 60_000);
    if (s.state === "stalled") out.push(`no good poll for ${minutes(now - (this.lastSyncAt ?? now))} minutes${this.error ? `: ${this.error}` : ""}`);
    else if (s.state === "paused") out.push(s.rpcBudget?.expired ? "RPC reads are past their end date; serving stored data" : "the RPC request allowance is spent; serving stored data");
    else if (s.state === "syncing" && now - this.bootedAt > SYNC_GRACE_MS) out.push(`the first sync hasn't finished after ${minutes(now - this.bootedAt)} minutes${this.error ? `: ${this.error}` : ""}`);
    if (this.watch.failures >= WATCH_FAILURES) out.push(`the collection watcher has failed ${this.watch.failures} scans in a row: ${this.watch.error}`);
    return out;
  }

  /** Start everything: the first sync (in the background), then the poller, the worker and the watcher. */
  start(): void {
    if (this.offline || !this.stopped) return;
    this.stopped = false;
    if (!this.ingester) {
      if (this.enrichmentMode !== "off") this.views.start();
      return;
    }
    void this.firstSync().then(() => {
      if (this.stopped) return;
      this.timers.push(setInterval(() => void this.poll(), this.pollMs));
      if (this.enrichmentMode !== "off") {
        this.views.start();
        this.timers.push(setInterval(() => void this.scan(), this.watchMs));
        void this.scan();
        this.timers.push(setInterval(() => void this.listTokens(), this.tokensMs));
        void this.listTokens();
      }
      if (this.timestampBackfill) {
        void this.dateBlocks();
        this.timers.push(setInterval(() => void this.dateBlocks(), 5 * 60_000));
      }
    });
  }

  private async dateBlocks(): Promise<void> {
    if (this.dating || !this.ingester || !this.canReadRpc("maintenance")) return;
    this.dating = true;
    try {
      const filled = await withRpcWorkload("maintenance", "timestamps", () => this.ingester!.backfillTimestamps());
      if (filled > 0) this.say(`Timestamps: filled ${filled} blocks stored before they were kept`);
    } catch (error) {
      this.say(`Timestamps: retrying later (${error instanceof Error ? error.message : String(error)})`);
    } finally {
      this.dating = false;
    }
  }

  stop(): void {
    this.stopped = true;
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    this.views.stop();
  }

  private say(line: string) {
    console.log(`[${this.slug}] ${line}`);
  }

  /** The first sync, retried until it lands, then the recount. */
  private async firstSync(): Promise<void> {
    for (let attempt = 0; !this.stopped; attempt++) {
      if (!this.canReadRpc()) {
        await new Promise<void>((resolve) => { const timer = setTimeout(resolve, 60_000); timer.unref?.(); });
        continue;
      }
      try {
        if (!this.checked) {
          await withRpcWorkload("ingestion", "startup-check", async () => this.beforeSync?.());
          this.checked = true;
        }
        const fresh = await withRpcWorkload("ingestion", "sync", () => this.ingester!.sync((from, to, head) => {
          this.head = head;
          if (head - from > 10_000n) this.say(`backfill ${from} … ${to} (head ${head})`);
        }));
        this.lastSyncAt = Date.now();
        this.error = null;
        const s = this.store;
        this.say(`Synced: ${this.log?.count() ?? fresh} events (${fresh} new) → ${s.identities.size} identities, ${s.agents.size} agents, ${s.attestations.size} attestations, ${s.dropped.length} dropped`);
        if (await this.verifyBackfill()) {
          this.state = "live";
          return;
        }
      } catch (e) {
        this.error = firstLine(e);
        const wait = Math.min(60_000, 2_000 * 2 ** attempt);
        this.say(`First sync failed, trying again in ${wait / 1000}s: ${this.error}`);
        await new Promise((r) => setTimeout(r, wait));
      }
    }
  }

  /**
   * Load-balanced public RPCs can silently return incomplete logs for a chunk - observed in the
   * wild (a backfill came back one AgentBound short with no error). Cross-check the log against
   * one full-range query; on mismatch, forget this chain's log and fold, and the caller syncs
   * again from the cutover. Skipped if the RPC caps full-range queries. True when the log stands.
   */
  private async verifyBackfill(): Promise<boolean> {
    if (this.verifyFrom === undefined || !this.log || !this.ingester || !this.canReadRpc("maintenance")) return true;
    const count = this.log.count();
    try {
      const fullRange = await withRpcWorkload("maintenance", "recount", () => this.client.getLogs({ address: this.adapter, fromBlock: this.verifyFrom!, toBlock: this.ingester!.next - 1n }));
      if (fullRange.length > count) {
        this.say(`BACKFILL MISMATCH: the event log holds ${count} events but a full-range query returned ${fullRange.length} - the RPC returned incomplete logs. Re-indexing this chain.`);
        this.log.reset();
        this.store.reset();
        this.ingester.replay();
        return false;
      }
      if (fullRange.length < count) this.say(`Backfill verification inconclusive: full-range recount saw ${fullRange.length} < ${count}.`);
      else this.say(`Backfill verified: full-range recount matches (${count} events).`);
    } catch {
      this.say("Backfill verification skipped: RPC rejected the full-range query.");
    }
    return true;
  }

  private canReadRpc(workload: RpcWorkload = "ingestion"): boolean {
    if (this.offline || this.stopped) return false;
    const budget = this.rpcBudget?.();
    if (!budget) return true;
    const allocation = budget.workloads[workload];
    return !budget.expired && budget.remaining > 0 && budget.minuteUsed < budget.minuteLimit && allocation.remaining > 0 && allocation.minuteUsed < allocation.minuteLimit;
  }

  /** Requests a workload may still make this minute, under its own allowance and the one all share. */
  private rpcRoom(workload: RpcWorkload): number {
    const budget = this.rpcBudget?.();
    if (!budget) return Infinity;
    const allocation = budget.workloads[workload];
    return Math.max(0, Math.min(budget.minuteLimit - budget.minuteUsed, allocation.minuteLimit - allocation.minuteUsed));
  }

  private polling = false;
  private async poll(): Promise<void> {
    if (this.polling || !this.canReadRpc()) return;
    this.polling = true;
    try {
      await withRpcWorkload("ingestion", "sync", () => this.ingester!.sync((_from, _to, head) => (this.head = head)));
      this.lastSyncAt = Date.now();
      this.error = null;
    } catch (e) {
      this.error = firstLine(e);
    } finally {
      this.polling = false;
    }
  }

  /** A stretch of token listing: a few calls, so a big collection fills in over minutes without crowding the rest. */
  private async listTokens(): Promise<void> {
    if (!this.canReadRpc("enrichment")) return;
    try {
      await withRpcWorkload("enrichment", "tokens", () => this.tokens.work(this.tokenCalls));
    } catch (e) {
      this.say(`Token listing failed, retrying next round: ${firstLine(e)}`);
    }
  }

  private scanning = false;
  /** The bound contracts, up to the block the ingester has synced, so every event maps onto records the store has. */
  private async scan(): Promise<void> {
    if (this.scanning || !this.watcher || !this.ingester || !this.canReadRpc("enrichment")) return;
    this.scanning = true;
    try {
      const d = await withRpcWorkload("enrichment", "watcher", () => this.watcher!.scan(this.ingester!.next - 1n));
      if (d.holders.size + d.cards.size + d.contracts.size > 0) this.say(`Watch: ${d.holders.size} holders, ${d.cards.size} cards, ${d.contracts.size} contracts to read again`);
      this.views.mark(d);
      this.watch.lastOkAt = Date.now();
      this.watch.failures = 0;
      this.watch.error = null;
    } catch (e) {
      this.watch.failures++;
      this.watch.error = firstLine(e);
      this.say(`Watch scan failed, retrying next round: ${firstLine(e)}`);
    } finally {
      this.scanning = false;
    }
  }
}

/**
 * One line that says why. viem wraps the real reason - a 429, our own request budget saying no,
 * a timeout - in "HTTP request failed." with the cause in `details`; the status line and the log
 * carry that reason too, so the counters needn't be read to know which limit a chain is at.
 */
function firstLine(e: unknown): string {
  if (!(e instanceof Error)) return String(e);
  const line = e.message.split("\n")[0];
  const details = (e as { details?: unknown }).details;
  const reason = typeof details === "string" && details.trim() ? details.split("\n")[0].trim() : null;
  return reason && reason !== line ? `${line} (${reason})` : line;
}
