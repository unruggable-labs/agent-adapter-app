/**
 * The .eth names a wallet holds, for the create wizard's list (app/src/lib/ens.ts). enswhois
 * knows; the chain can't be asked "what does this address own". The API process asks it, with
 * our key, so a visitor's browser isn't held to enswhois's five-a-minute limit for callers
 * without one. It is a list to pick from and nothing more: the app looks the picked name up on
 * the chain itself, so a stale row can't bind the wrong token.
 *
 * Kept for a minute a wallet, in memory. Not the chain, and not asked by a page view: only the
 * wizard's ENS step asks, for the connected wallet.
 */

export interface OwnedName {
  name: string;
  /** Where the name lives; null when there's no token behind it (an unwrapped v1 subname). */
  where: "ENSv2" | "ENSv1" | "ENSv1, wrapped" | null;
}
export interface OwnedNames {
  names: OwnedName[];
  /** There are more than we asked for. */
  more: boolean;
}

const ENSWHOIS = "https://api.enswhois.com";
const PAGE_SIZE = 100;
const KEEP_MS = 60_000;
const KEPT = 500;

type Row = { name?: string | null; registry?: string; ownership?: { is_wrapped?: boolean } };

export class OwnedNamesLookup {
  /** How asking has gone lately, for the health endpoint. */
  readonly health = { lastOkAt: null as number | null, failures: 0, error: null as string | null };
  private readonly kept = new Map<string, { at: number; value: Promise<OwnedNames> }>();
  private readonly ask: typeof fetch;
  private readonly now: () => number;
  private readonly apiKey: string | undefined;
  /** Pages asked for at most: five hundred names with a key; without one enswhois allows five requests a minute, for everyone on this box together. */
  private readonly pages: number;

  constructor(opts: { apiKey?: string; fetch?: typeof fetch; now?: () => number } = {}) {
    this.apiKey = opts.apiKey || undefined;
    this.ask = opts.fetch ?? fetch;
    this.now = opts.now ?? Date.now;
    this.pages = this.apiKey ? 5 : 1;
  }

  /** Throws when enswhois can't be asked; the wizard falls back to typing the name. */
  of(owner: string): Promise<OwnedNames> {
    const key = owner.toLowerCase();
    const had = this.kept.get(key);
    if (had && this.now() - had.at < KEEP_MS) return had.value;
    const value = this.read(key).then(
      (v) => {
        Object.assign(this.health, { lastOkAt: this.now(), failures: 0, error: null });
        return v;
      },
      (e) => {
        this.kept.delete(key);
        this.health.failures++;
        this.health.error = e instanceof Error ? e.message.split("\n")[0] : String(e);
        throw e;
      },
    );
    for (const [k, v] of this.kept) if (this.now() - v.at >= KEEP_MS) this.kept.delete(k);
    if (this.kept.size >= KEPT) this.kept.delete(this.kept.keys().next().value!);
    this.kept.set(key, { at: this.now(), value });
    return value;
  }

  private async read(owner: string): Promise<OwnedNames> {
    const rows: Row[] = [];
    let more = false;
    for (let page = 1; page <= this.pages; page++) {
      const res = await this.ask(`${ENSWHOIS}/address/${owner}/domains?page=${page}&page_size=${PAGE_SIZE}&include_expired=false`, {
        headers: this.apiKey ? { "x-api-key": this.apiKey } : {},
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) throw new Error(`enswhois answered ${res.status}`);
      const json = (await res.json()) as { results?: Row[]; total?: number; page_size?: number };
      rows.push(...(json.results ?? []));
      // It says how many it gave a page, which may be fewer than asked for.
      const left = (json.total ?? 0) > page * (json.page_size ?? PAGE_SIZE);
      if (!left || !json.results?.length) break;
      more = page === this.pages;
    }
    const names = new Map<string, OwnedName>();
    for (const r of rows) {
      const name = r.name?.toLowerCase();
      if (!name || !name.endsWith(".eth") || names.has(name)) continue;
      names.set(name, { name, where: r.registry === "ensv2" ? "ENSv2" : r.ownership?.is_wrapped ? "ENSv1, wrapped" : name.split(".").length === 2 ? "ENSv1" : null });
    }
    // The ones that can be bound first, then by name.
    return { names: [...names.values()].sort((a, b) => Number(!a.where) - Number(!b.where) || a.name.localeCompare(b.name)), more };
  }
}
