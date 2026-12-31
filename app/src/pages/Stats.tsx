import { useEffect, useMemo, useState, type ReactNode } from "react";
import { ChartLegend, LineChart, type ChartSeries } from "../components/chart";
import { ChainIcon } from "../components/chains";
import { Empty, EventDate, MultiSelect, Pager, Skeleton, SkeletonRows, StandardBadge, Tip } from "../components/ui";
import { statsApi, type ProjectRow, type StatsBucket, type StatsOverview, type StatsSeries } from "../lib/api";
import { fmt, statsSourceFor, explorerOriginFor, NETWORKS, STANDARD_NAMES, type NetworkId } from "../lib/chain";
import { usePageParam } from "../lib/url";

/**
 * How used is the adapter. On a chain's explorer this shows that chain; on stats.adapterscan.com it
 * shows every chain, combined, with a chain mix to choose from. Each chain's indexer answers for
 * itself (/api/stats) and this page adds the answers up - there is no shared database. The window,
 * bucket and chain mix live in the URL so a view can be shared.
 */

type Range = "7d" | "30d" | "90d" | "all";
const RANGES: { id: Range; label: string }[] = [{ id: "7d", label: "7d" }, { id: "30d", label: "30d" }, { id: "90d", label: "90d" }, { id: "all", label: "All" }];
const DAY = 86400;
const PAGE = 25;

interface Loaded {
  overview: Record<NetworkId, StatsOverview>;
  claims: Record<NetworkId, StatsSeries>;
  registrations: Record<NetworkId, StatsSeries>;
  identities: Record<NetworkId, StatsSeries>;
  /** Attestations, the total first and then one series per type. */
  attestations: Record<NetworkId, StatsSeries>;
  /** New projects, new wallets and active wallets per bucket. */
  newProjects: Record<NetworkId, StatsSeries>;
  newWallets: Record<NetworkId, StatsSeries>;
  activeWallets: Record<NetworkId, StatsSeries>;
  /** Profiles naming an operating wallet for the first time, and links first verified both ways. */
  operatingWallets: Record<NetworkId, StatsSeries>;
  verifiedWallets: Record<NetworkId, StatsSeries>;
  projects: (ProjectRow & { chain: NetworkId })[];
  failed: NetworkId[];
}

/** A project picked for the chart: its bound address, and which chain it is on. In the URL as the
 *  address alone when that names one project among the selected chains, chain:address when the
 *  same address is a project on more than one of them. A pick from a link may wait for the
 *  projects to load before it knows its chain. */
interface Pick {
  chain: NetworkId | null;
  address: string;
}
const MAX_COMPARE = 6;
/** One hue per compared project, the app's named palette, in an order that stays apart on a chart. */
const COMPARE_COLORS = ["var(--c-blue)", "var(--c-pink)", "var(--c-orange)", "var(--c-violet)", "var(--c-teal)", "var(--c-amber)"];
/** The kinds of statement, as the API's series are keyed, in the order the chart draws them. */
const ATTESTATION_KINDS: { key: string; label: string; color: string }[] = [
  { key: "STAR", label: "Stars", color: "var(--c-amber)" },
  { key: "RATING", label: "Ratings", color: "var(--c-blue)" },
  { key: "REVIEW", label: "Reviews", color: "var(--c-pink)" },
  { key: "INTERACTION", label: "Transactions", color: "var(--c-emerald)" },
  { key: "CONFIRM_ACCOUNT", label: "Account confirmations", color: "var(--c-violet)" },
];
const pickKey = (p: Pick) => `${p.chain ?? "?"}:${p.address}`;

function readUrl() {
  const p = new URLSearchParams(location.search);
  return {
    range: (RANGES.some((r) => r.id === p.get("range")) ? p.get("range") : "30d") as Range,
    bucket: (["day", "week", "month"].includes(p.get("bucket") ?? "") ? p.get("bucket") : "auto") as StatsBucket | "auto",
    chains: p.get("chains")?.split(",").filter(Boolean) ?? null,
    cumulative: p.get("cumulative") === "1",
    hidden: p.get("hide")?.split(",").filter(Boolean) ?? [],
    withTotal: p.get("total") !== "0",
    compare: (p.get("project")?.split(",") ?? [])
      .map((s) => {
        const [chain, address] = s.includes(":") ? s.split(":") : [null, s];
        return { chain, address: address?.toLowerCase() };
      })
      .filter((x): x is { chain: string | null; address: string } => !!x.address && /^0x[0-9a-f]{40}$/.test(x.address)),
  };
}

/** The end of the window asked for: the next hour mark, in unix seconds. */
const windowEnd = () => Math.ceil((Date.now() / 1000 + 1) / 3600) * 3600;

export function StatsPage({ chains: offered, allChains = false }: { chains: NetworkId[]; allChains?: boolean }) {
  // The window ends at the next hour mark, so everyone looking asks for the same one and
  // the indexer answers from what it has kept (service.ts keeps stats answers). `tick` asks again
  // each minute: the same question, which costs nothing unless the chain has new events.
  const [now, setNow] = useState(windowEnd);
  const [tick, setTick] = useState(0);
  const initial = useMemo(readUrl, []);
  const [range, setRange] = useState<Range>(initial.range);
  const [bucketChoice, setBucketChoice] = useState<StatsBucket | "auto">(initial.bucket);
  const [cumulative, setCumulative] = useState(initial.cumulative);
  // Testnets are off by default when combining chains; on a single chain's explorer there is no choice.
  const [chains, setChains] = useState<NetworkId[]>(() =>
    allChains ? (initial.chains?.filter((c) => offered.includes(c)) ?? offered.filter((c) => !NETWORKS[c].chain.testnet)) : offered,
  );
  // Projects on the chart. On a single chain's page the URL carries just the address.
  const [compare, setCompare] = useState<Pick[]>(() =>
    initial.compare.map((c) => ({ chain: c.chain && offered.includes(c.chain) ? c.chain : allChains ? null : offered[0], address: c.address })).slice(0, MAX_COMPARE),
  );
  const [compareSeries, setCompareSeries] = useState<Record<string, StatsSeries["series"][number]>>({});
  // Whether the whole stays on the chart while comparing. Off, the scale fits the compared projects alone.
  const [withTotal, setWithTotal] = useState(initial.withTotal);
  // Lines taken off the attestations chart, by key, so a busy kind doesn't flatten the quiet ones.
  const [hidden, setHidden] = useState<string[]>(initial.hidden);
  const [data, setData] = useState<Loaded | null>(null);
  /** The view `data` was loaded for (see `view`). */
  const [loadedView, setLoadedView] = useState<string | null>(null);
  const [firstEvent, setFirstEvent] = useState<number | null>(null);
  const [error, setError] = useState(false);

  // Keep the view in the URL.
  useEffect(() => {
    const p = new URLSearchParams(location.search);
    for (const k of ["range", "bucket", "cumulative", "chains", "project", "total", "hide"]) p.delete(k);
    if (hidden.length) p.set("hide", hidden.join(","));
    if (range !== "30d") p.set("range", range);
    if (bucketChoice !== "auto") p.set("bucket", bucketChoice);
    if (cumulative) p.set("cumulative", "1");
    if (allChains) p.set("chains", chains.join(","));
    // A pick is just its address unless that address is a project on more than one selected chain.
    const ambiguous = (c: Pick) => (data?.projects.filter((r) => r.address === c.address && chains.includes(r.chain)).length ?? 0) > 1;
    if (compare.length) p.set("project", compare.map((c) => (allChains && c.chain && ambiguous(c) ? pickKey(c) : c.address)).join(","));
    if (compare.length && !withTotal) p.set("total", "0");
    const qs = p.toString();
    history.replaceState(null, "", `${location.pathname}${qs ? `?${qs}` : ""}`);
  }, [range, bucketChoice, cumulative, chains, allChains, compare, withTotal, data, hidden]);

  // Picks from a link without a chain: the first selected chain that has the project.
  useEffect(() => {
    if (!data || !compare.some((c) => c.chain === null)) return;
    setCompare((cur) =>
      cur.flatMap((c) => {
        if (c.chain !== null) return [c];
        const found = data.projects.find((r) => r.address === c.address && chains.includes(r.chain));
        return found ? [{ chain: found.chain, address: c.address }] : [];
      }),
    );
  }, [data, compare, chains]);

  const from = range === "7d" ? now - 7 * DAY : range === "30d" ? now - 30 * DAY : range === "90d" ? now - 90 * DAY : firstEvent ?? now - 365 * DAY;
  const window = { from, to: now };
  // Auto: days for anything up to two months, weeks up to about a year, months beyond - so "All" on a young chain still shows a shape.
  const span = now - from;
  const bucket: StatsBucket = bucketChoice !== "auto" ? bucketChoice : span <= 60 * DAY ? "day" : span <= 400 * DAY ? "week" : "month";

  const view = `${chains.join(",")}|${bucket}|${range}`;

  useEffect(() => {
    let cancelled = false;
    let refreshTimer: ReturnType<typeof setTimeout> | undefined;
    setError(false);
    (async () => {
      const results = await Promise.all(
        chains.map(async (c) => {
          const s = statsApi(statsSourceFor(c));
          try {
            // One request a chain: the overview, the seven series and the projects come together.
            const { overview, series, projects } = await s.page(bucket, window);
            return { c, overview, claims: series.claims, registrations: series.registrations, identities: series.identities, attestations: series.attestations, newProjects: series.projects, newWallets: series.users, activeWallets: series.activeUsers, operatingWallets: series.operatingWallets, verifiedWallets: series.verifiedWallets, projects: projects.items.map((r) => ({ ...r, chain: c })), ok: true as const };
          } catch {
            return { c, ok: false as const };
          }
        }),
      );
      if (cancelled) return;
      const loaded: Loaded = { overview: {}, claims: {}, registrations: {}, identities: {}, attestations: {}, newProjects: {}, newWallets: {}, activeWallets: {}, operatingWallets: {}, verifiedWallets: {}, projects: [], failed: [] };
      for (const r of results) {
        if (!r.ok) {
          loaded.failed.push(r.c);
          continue;
        }
        loaded.overview[r.c] = r.overview;
        loaded.claims[r.c] = r.claims;
        loaded.registrations[r.c] = r.registrations;
        loaded.identities[r.c] = r.identities;
        loaded.attestations[r.c] = r.attestations;
        loaded.newProjects[r.c] = r.newProjects;
        loaded.newWallets[r.c] = r.newWallets;
        loaded.activeWallets[r.c] = r.activeWallets;
        loaded.operatingWallets[r.c] = r.operatingWallets;
        loaded.verifiedWallets[r.c] = r.verifiedWallets;
        loaded.projects.push(...r.projects);
      }
      if (loaded.failed.length === chains.length && chains.length > 0) setError(true);
      setData(loaded);
      setLoadedView(view);
      // "All" starts at the first event any selected chain has. Learned from the first answer, then applied.
      const firsts = Object.values(loaded.overview).map((o) => o.totals.firstEvent).filter((t): t is number => t !== null);
      if (firsts.length) setFirstEvent(Math.min(...firsts));
      refreshTimer = setTimeout(() => {
        setNow(windowEnd());
        setTick((n) => n + 1);
      }, 60_000);
    })();
    return () => {
      cancelled = true;
      clearTimeout(refreshTimer);
    };
  }, [chains.join(","), bucket, from, now, tick]);

  // One identities series per compared project, from its own chain.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const out: Record<string, StatsSeries["series"][number]> = {};
      const byChain = new Map<NetworkId, string[]>();
      for (const c of compare) if (c.chain) byChain.set(c.chain, [...(byChain.get(c.chain) ?? []), c.address]);
      await Promise.all(
        [...byChain].map(async ([chain, addrs]) => {
          try {
            const r = await statsApi(statsSourceFor(chain)).series("identities", bucket, window, { projects: addrs });
            for (const sr of r.series) if (sr.key !== "total") out[`${chain}:${sr.key}`] = sr;
          } catch {
            // the chain didn't answer; its lines stay off until the next change of view
          }
        }),
      );
      if (!cancelled) setCompareSeries(out);
    })();
    return () => {
      cancelled = true;
    };
  }, [compare.map(pickKey).join(","), bucket, from, now]);

  // What's on screen is for the view it was asked for. Change the range, the bucket or the chains
  // and the figures are loading again until that view's answer is in - not the last view's numbers
  // sitting there as if nothing had happened. The half-minute refresh of the same view swaps in place.
  const shown = loadedView === view ? data : null;

  const figures = useMemo(() => sumFigures(shown ? Object.values(shown.overview) : []), [shown]);
  const chart = useMemo<ChartSeries[]>(() => {
    if (!shown) return [];
    const sum = (byChain: Record<NetworkId, StatsSeries>) => sumSeries(Object.values(byChain).map((s) => s.series[0].points));
    const total = sum(shown.identities);
    const claims = sum(shown.claims);
    const regs = sum(shown.registrations);
    const run = (pts: { t: string; v: number }[]) => (cumulative ? pts.reduce<{ t: string; v: number }[]>((acc, p) => [...acc, { t: p.t, v: (acc[acc.length - 1]?.v ?? 0) + p.v }], []) : pts);
    if (compare.length === 0)
      return [
        { key: "identities", label: "Identities", color: "var(--accent)", points: run(total), whole: true },
        { key: "claims", label: "Counterfactual registrations", color: "var(--c-amber)", points: run(claims) },
        { key: "registrations", label: "ERC-8004 registrations", color: "var(--c-emerald)", points: run(regs) },
      ];
    // Comparing: the whole as a quiet line (unless hidden, so the scale fits the projects), each project in its own colour, on the same buckets as the total.
    const lines: ChartSeries[] = withTotal ? [{ key: "identities", label: "All identities", color: "var(--text-3)", points: run(total), whole: true }] : [];
    compare.forEach((c, i) => {
      const sr = compareSeries[pickKey(c)];
      const byT = new Map((sr?.points ?? []).map((p) => [p.t, p.v]));
      const row = shown.projects.find((r) => r.chain === c.chain && r.address === c.address);
      const label = `${row?.name ?? `${c.address.slice(0, 8)}…${c.address.slice(-4)}`}${allChains && c.chain ? ` · ${NETWORKS[c.chain].label}` : ""}`;
      lines.push({ key: pickKey(c), label, color: COMPARE_COLORS[i % COMPARE_COLORS.length], points: run(total.map((p) => ({ t: p.t, v: byT.get(p.t) ?? 0 }))) });
    });
    return lines;
  }, [shown, cumulative, compare, compareSeries, allChains, withTotal]);

  // Statements by kind, every chain added up, on the total's buckets. A kind nobody used is a flat line at zero.
  const statements = useMemo<(ChartSeries & { count: number })[]>(() => {
    if (!shown) return [];
    const all = Object.values(shown.attestations);
    const of = (key: string) => sumSeries(all.map((s) => s.series.find((x) => x.key === key)?.points ?? []));
    const total = of("total");
    const run = (pts: { t: string; v: number }[]) => (cumulative ? pts.reduce<{ t: string; v: number }[]>((acc, p) => [...acc, { t: p.t, v: (acc[acc.length - 1]?.v ?? 0) + p.v }], []) : pts);
    const line = (key: string, label: string, color: string, whole = false) => {
      const byT = new Map(of(key).map((p) => [p.t, p.v]));
      const pts = total.map((p) => ({ t: p.t, v: byT.get(p.t) ?? 0 }));
      return { key, label, color, points: run(pts), count: pts.reduce((a, p) => a + p.v, 0), ...(whole ? { whole: true } : {}) };
    };
    return [line("total", "All attestations", "var(--accent)", true), ...ATTESTATION_KINDS.map((k) => line(k.key, k.label, k.color))];
  }, [shown, cumulative]);

  // Growth: new projects, and wallets - new ones and the ones that did something - every chain added up.
  const growth = useMemo(() => {
    if (!shown) return null;
    const total = (by: Record<NetworkId, StatsSeries>) => sumSeries(Object.values(by).map((s) => s.series[0]?.points ?? []));
    const run = (pts: { t: string; v: number }[]) => (cumulative ? pts.reduce<{ t: string; v: number }[]>((acc, p) => [...acc, { t: p.t, v: (acc[acc.length - 1]?.v ?? 0) + p.v }], []) : pts);
    const line = (key: string, label: string, color: string, pts: { t: string; v: number }[], add = true): ChartSeries & { count: number } => ({ key, label, color, points: add ? run(pts) : pts, count: pts.reduce((a, p) => a + p.v, 0) });
    return {
      projects: [line("projects", "New projects", "var(--accent)", total(shown.newProjects))],
      // Active wallets can't be added up over time: the same wallet is active in many weeks. Cumulative shows the new ones alone.
      wallets: [line("new", "New wallets", "var(--c-blue)", total(shown.newWallets)), ...(cumulative ? [] : [line("active", "Active wallets", "var(--c-emerald)", total(shown.activeWallets), false)])],
      operating: [line("named", "Operating wallets", "var(--c-blue)", total(shown.operatingWallets)), line("verified", "Verified wallets", "var(--c-emerald)", total(shown.verifiedWallets))],
    };
  }, [shown, cumulative]);

  const toggleCompare = (pick: Pick) =>
    setCompare((cur) => (cur.some((c) => pickKey(c) === pickKey(pick)) ? cur.filter((c) => pickKey(c) !== pickKey(pick)) : cur.length >= MAX_COMPARE ? cur : [...cur, pick]));

  return (
    <div className="page page-wide fade-in">
      <div className="page-head wrap">
        <h1 className="page-title">{allChains ? "Adapter usage" : `Adapter usage on ${NETWORKS[offered[0]].label}`}</h1>
        <div className="head-actions wrap" style={{ gap: 10 }}>
          <div className="seg">
            {RANGES.map((r) => <button key={r.id} className={range === r.id ? "active" : ""} onClick={() => setRange(r.id)}>{r.label}</button>)}
          </div>
          <select className="select" style={{ width: "auto" }} value={bucketChoice} onChange={(e) => setBucketChoice(e.target.value as StatsBucket | "auto")} aria-label="Bucket">
            <option value="auto">By {bucket} (auto)</option>
            <option value="day">By day</option>
            <option value="week">By week</option>
            <option value="month">By month</option>
          </select>
          <label className="row" style={{ gap: 6, fontSize: 12.5 }}>
            <input type="checkbox" checked={cumulative} onChange={(e) => setCumulative(e.target.checked)} /> Cumulative
          </label>
        </div>
      </div>

      {data && <div className="row wrap small t3" style={{ gap: 12, marginBottom: 14 }}>
        {Object.entries(data.overview).map(([chain, o]) => <span key={chain}>{NETWORKS[chain].label}: {o.indexed?.state ?? "indexed"}{o.indexed?.lastSyncAt != null && <> · synced <EventDate timestamp={o.indexed.lastSyncAt / 1000} /></>}{o.indexed?.syncedTo && <> · block {o.indexed.syncedTo}</>}</span>)}
        <span>Refreshes every minute. Dates use UTC.</span>
      </div>}
      {allChains && (
        <div className="row wrap" style={{ gap: 6, marginBottom: 14 }}>
          <span className="t3 small">Chains</span>
          {offered.map((c) => {
            const on = chains.includes(c);
            return (
              <button key={c} className={`btn btn-sm${on ? " is-active" : ""}`} onClick={() => setChains(on ? chains.filter((x) => x !== c) : [...chains, c])}>
                <ChainIcon id={c} size={14} />{NETWORKS[c].label}{NETWORKS[c].chain.testnet && <span className="t3"> · testnet</span>}
              </button>
            );
          })}
        </div>
      )}

      {error && <div className="callout callout-warn" style={{ marginBottom: 14 }}><b>Can't reach the indexer{chains.length > 1 ? "s" : ""}.</b> Retrying automatically.</div>}
      {shown && shown.failed.length > 0 && !error && (
        <div className="callout callout-warn" style={{ marginBottom: 14 }}><b>{shown.failed.map((c) => NETWORKS[c].label).join(", ")} didn't answer.</b> The figures below leave {shown.failed.length === 1 ? "it" : "them"} out.</div>
      )}

      <div className="stat-panels stats-tiles">
        <Tile label="Identities" tip="UBIDs brought into being in the window: a counterfactual claim or an ERC-8004 registration, whichever came first." figure={figures.identities} loading={!shown} />
        <Tile label="ERC-8004 registrations" tip="Agents minted on the shared registry through the adapter." figure={figures.registrations} loading={!shown} />
        <Tile href={`${explorerOriginFor(chains[0] ?? offered[0])}/identities?registration=claimed&from=${from}&to=${now}${chains.length ? `&chain=${chains.join(",")}` : ""}`} label="Counterfactual registrations" tip="First explicit counterfactual registration per identity in this window. Stars and other feedback are separate. Includes identities later minted as ERC-8004 agents." figure={figures.claims} loading={!shown} />
        <Tile label="Referenced-only identities" tip="Distinct UBIDs first mentioned in feedback in this window that still have no identity record. Stars can reference a UBID, but do not register it." figure={figures.references} loading={!shown} href={`${explorerOriginFor(chains[0] ?? offered[0])}/attestations?resolution=unresolved&from=${from}&to=${now}${chains.length ? `&chain=${chains.join(",")}` : ""}`} />
        <Tile label="Attestations" tip="Stars, ratings, reviews, transaction records and account confirmations that verified." figure={figures.attestations} loading={!shown} />
        <Tile label="Attesters" tip="Distinct addresses that made a statement in the window." figure={figures.attesters} loading={!shown} />
        <Tile label="Wallet links" tip="Agents naming an operating wallet, and wallets pointing back at an agent." figure={figures.wallets} loading={!shown} />
        <Tile label="New projects" tip="Collections and contracts whose first identity appeared in the window." figure={figures.projects} loading={!shown} />
        <Tile label="Active identities" tip="UBIDs touched by any event in the window." figure={figures.active} loading={!shown} />
      </div>

      <div className="card" style={{ marginBottom: 14 }}>
        <div className="row spread wrap" style={{ marginBottom: 8 }}>
          <div className="section-label" style={{ margin: 0 }}>
            Identities per {bucket}{cumulative ? ", cumulative" : ""}{compare.length > 0 && ` · ${compare.length === 1 ? "one project" : `${compare.length} projects`}${withTotal ? " against the whole" : " compared"}`}
          </div>
          <ChartLegend series={chart} whole={compare.length > 0 ? { label: "All identities", color: "var(--text-3)", checked: withTotal, onToggle: setWithTotal } : undefined} />
        </div>
        {compare.length > 0 && (
          <div className="row wrap" style={{ gap: 6, marginBottom: 10 }}>
            {chart.slice(withTotal ? 1 : 0).map((line, i) => (
              <span key={line.key} className="badge badge-outline" style={{ height: 24, gap: 6 }}>
                <span className="chart-swatch" style={{ background: line.color }} />{line.label}
                <button className="t3" aria-label={`Stop comparing ${line.label}`} title="Remove from the chart" onClick={() => toggleCompare(compare[i])}>✕</button>
              </span>
            ))}
            <button className="btn btn-ghost btn-sm" onClick={() => setCompare([])}>Clear</button>
          </div>
        )}
        {shown ? <LineChart bucket={bucket} series={chart} /> : <div className="chart-empty" style={{ height: 280 }}><Skeleton w="40%" /></div>}
        {shown && Object.values(shown.overview).some((o) => o.totals.blocksWithoutTimestamp > 0) && (
          <p className="hint" style={{ margin: "8px 0 0" }}>Some older blocks are still being dated by the indexer; they join the chart as that finishes.</p>
        )}
      </div>

      <div className="card" style={{ marginBottom: 14 }}>
        <div className="row spread wrap" style={{ marginBottom: 8 }}>
          <div className="section-label" style={{ margin: 0 }}>Attestations per {bucket}{cumulative ? ", cumulative" : ""}</div>
          {shown && <span className="t3 small">Counts are for this window. Click a line to hide it.</span>}
        </div>
        {shown && (
          <div className="row wrap" style={{ gap: 6, marginBottom: 10 }}>
            {statements.map((s) => {
              const on = !hidden.includes(s.key);
              return (
                <button key={s.key} className={`btn btn-sm${on ? " is-active" : ""}`} aria-pressed={on} title={on ? "Take this line off the chart" : "Put this line back on the chart"} onClick={() => setHidden(on ? [...hidden, s.key] : hidden.filter((k) => k !== s.key))}>
                  <span className="chart-swatch" style={{ background: s.color, opacity: on ? 1 : 0.35 }} />{s.label} <b className="num">{s.count.toLocaleString("en-US")}</b>
                </button>
              );
            })}
          </div>
        )}
        {shown ? <LineChart bucket={bucket} series={statements.filter((s) => !hidden.includes(s.key))} /> : <div className="chart-empty" style={{ height: 280 }}><Skeleton w="40%" /></div>}
      </div>

      <div className="card" style={{ marginBottom: 14 }}>
        <div className="row spread wrap" style={{ marginBottom: 8 }}>
          <div className="section-label" style={{ margin: 0 }}>Projects per {bucket}{cumulative ? ", cumulative" : ""}</div>
          {growth && <span className="t3 small"><b className="num">{growth.projects[0].count.toLocaleString("en-US")}</b> new in this window</span>}
        </div>
        {growth ? <LineChart bucket={bucket} series={growth.projects} /> : <div className="chart-empty" style={{ height: 280 }}><Skeleton w="40%" /></div>}
        <p className="hint" style={{ margin: "8px 0 0" }}>A project is a collection or address that agents are bound to. It counts in the {bucket} its first agent appeared.</p>
      </div>

      <div className="card" style={{ marginBottom: 14 }}>
        <div className="row spread wrap" style={{ marginBottom: 8 }}>
          <div className="section-label" style={{ margin: 0 }}>Wallets per {bucket}{cumulative ? ", cumulative" : ""}</div>
          {growth && (
            <span className="row wrap" style={{ gap: 12 }}>
              {growth.wallets.map((s) => (
                <span key={s.key} className="t3 small"><span className="chart-swatch" style={{ background: s.color }} />{s.label}{s.key === "new" && <> <b className="num">{s.count.toLocaleString("en-US")}</b></>}</span>
              ))}
            </span>
          )}
        </div>
        {growth ? <LineChart bucket={bucket} series={growth.wallets} /> : <div className="chart-empty" style={{ height: 280 }}><Skeleton w="40%" /></div>}
        <p className="hint" style={{ margin: "8px 0 0" }}>
          A wallet is any address that registered an agent or left a star, rating or review. New is its first time. Active is any {bucket} it did something.
          {chains.length > 1 && " A wallet on two chains counts on each."}
        </p>
      </div>

      <div className="card" style={{ marginBottom: 14 }}>
        <div className="row spread wrap" style={{ marginBottom: 8 }}>
          <div className="section-label" style={{ margin: 0 }}>Operating wallets per {bucket}{cumulative ? ", cumulative" : ""}</div>
          {growth && (
            <span className="row wrap" style={{ gap: 12 }}>
              {growth.operating.map((s) => (
                <span key={s.key} className="t3 small"><span className="chart-swatch" style={{ background: s.color }} />{s.label} <b className="num">{s.count.toLocaleString("en-US")}</b></span>
              ))}
            </span>
          )}
        </div>
        {growth ? <LineChart bucket={bucket} series={growth.operating} /> : <div className="chart-empty" style={{ height: 280 }}><Skeleton w="40%" /></div>}
        <p className="hint" style={{ margin: "8px 0 0" }}>
          An operating wallet is the address an agent signs with. It counts when a profile first names one. It's verified once that wallet points back at the profile, and counts in the {bucket} that first happened.
        </p>
      </div>

      <ProjectsTable rows={shown?.projects ?? null} allChains={allChains} window={window} compare={compare} onToggleCompare={toggleCompare} />

      {data && (
        <p className="hint" style={{ marginTop: 12 }}>
          All time: {sumTotals(data, "identities").toLocaleString("en-US")} identities across {sumTotals(data, "projects").toLocaleString("en-US")} projects, {sumTotals(data, "attestations").toLocaleString("en-US")} attestations, {sumTotals(data, "events").toLocaleString("en-US")} events.
          {" "}Times are UTC.
        </p>
      )}
    </div>
  );
}

function sumFigures(overviews: StatsOverview[]) {
  const keys = ["identities", "registrations", "claims", "attestations", "attesters", "wallets", "projects", "active", "revocations", "references"] as const;
  const out = {} as Record<(typeof keys)[number], { value: number; prior: number }>;
  for (const k of keys) out[k] = { value: overviews.reduce((a, o) => a + (o.figures[k]?.value ?? 0), 0), prior: overviews.reduce((a, o) => a + (o.figures[k]?.prior ?? 0), 0) };
  return out;
}
function sumTotals(d: Loaded, k: "identities" | "projects" | "attestations" | "events"): number {
  return Object.values(d.overview).reduce((a, o) => a + o.totals[k], 0);
}
/** Series from several chains share buckets; add them point by point. */
function sumSeries(all: { t: string; v: number }[][]): { t: string; v: number }[] {
  const byT = new Map<string, number>();
  for (const pts of all) for (const p of pts) byT.set(p.t, (byT.get(p.t) ?? 0) + p.v);
  return [...byT].sort(([a], [b]) => (a < b ? -1 : 1)).map(([t, v]) => ({ t, v }));
}

function Tile({ label, tip, figure, loading, href }: { href?: string; label: string; tip: string; figure: { value: number; prior: number }; loading: boolean }) {
  const delta = figure.prior === 0 ? null : Math.round(((figure.value - figure.prior) / figure.prior) * 100);
  return (
    <div className="stat-panel">
      <div className="stat-panel-n">{loading ? <Skeleton w={40} /> : figure.value.toLocaleString("en-US")}</div>
      <div className="stat-panel-l row spread">
        <Tip tip={tip}>{href ? <a className="agent-link" href={href}>{label} →</a> : <span>{label}</span>}</Tip>
        {!loading && (
          delta === null
            ? figure.value > 0 && <span className="badge badge-outline" title="Nothing in the window before this one">new</span>
            : <span className={`badge ${delta > 0 ? "badge-ok" : delta < 0 ? "badge-danger" : ""}`} title={`${figure.prior.toLocaleString("en-US")} in the window before`}>{delta > 0 ? "+" : ""}{delta}%</span>
        )}
      </div>
    </div>
  );
}

type SortKey = "name" | "identities" | "registered" | "verifiedWallets" | "attestations" | "ratingAverage" | "stars" | "firstSeen" | "lastEvent";

/** The two ways an identity exists. A tick means the project has identities of that kind; both ticked means it has both. */
type RegistrationKind = "counterfactual" | "registered";
const REGISTRATION_KINDS: RegistrationKind[] = ["counterfactual", "registered"];
const REGISTRATION_LABEL: Record<RegistrationKind, string> = { counterfactual: "Counterfactual", registered: "On-chain" };
const hasKind = (r: ProjectRow, k: RegistrationKind) => (k === "registered" ? r.registered > 0 : r.registered < r.identities);

function ProjectsTable({ rows, allChains, window, compare, onToggleCompare }: { rows: (ProjectRow & { chain: NetworkId })[] | null; allChains: boolean; window: { from: number; to: number }; compare: Pick[]; onToggleCompare: (p: Pick) => void }) {
  const compared = new Set(compare.map(pickKey));
  const full = compare.length >= MAX_COMPARE;
  const [standards, setStandards] = useState<string[]>([]);
  // Which kinds of identity a project must have; none means any.
  const [registration, setRegistration] = useState<RegistrationKind[]>([]);
  const [active, setActive] = useState(false);
  const [q, setQ] = useState("");
  const [sort, setSort] = useState<SortKey>("lastEvent");
  const [dir, setDir] = useState<"asc" | "desc">("desc");
  const [page, setPage] = usePageParam(); // ?page=2 in the address bar, with the rest of the view
  useEffect(() => {
    if (page > 0) setPage(0, "replace");
  }, [standards.join(","), registration.join(","), active, q, sort, dir]);

  const shown = useMemo(() => {
    let list = rows ?? [];
    if (standards.length) list = list.filter((r) => r.standards.some((s) => standards.includes(s)));
    if (registration.length) list = list.filter((r) => registration.every((k) => hasKind(r, k)));
    if (active) list = list.filter((r) => r.lastEvent !== null && r.lastEvent >= window.from);
    const needle = q.trim().toLowerCase();
    if (needle) list = list.filter((r) => r.address.includes(needle) || (r.name ?? "").toLowerCase().includes(needle));
    return [...list].sort((a, b) => {
      const x = a[sort], y = b[sort];
      // A project with no value here (no date yet, no rating) goes last, whichever way the column runs.
      if (x === null || y === null) return x === y ? 0 : x === null ? 1 : -1;
      const cmp = typeof x === "number" && typeof y === "number" ? x - y : String(x).localeCompare(String(y));
      return dir === "asc" ? cmp : -cmp;
    });
  }, [rows, standards, registration.join(","), active, q, sort, dir, window.from]);

  const head = (key: SortKey, label: ReactNode, cls = "") => (
    <th className={cls}>
      <button className={`th-sort${sort === key ? " is-on" : ""}`} onClick={() => (sort === key ? setDir(dir === "asc" ? "desc" : "asc") : (setSort(key), setDir(key === "name" ? "asc" : "desc")))}>
        {label}{sort === key && <span aria-hidden> {dir === "asc" ? "↑" : "↓"}</span>}
      </button>
    </th>
  );

  function exportCsv() {
    const cols = ["chain", "address", "name", "standards", "identities", "registered", "attestations", "attesters", "ratingAverage", "ratings", "stars", "firstSeen", "lastEvent", "trustVerdict", "website", "verifiedWallets"] as const;
    const cell = (v: unknown) => {
      const s = Array.isArray(v) ? v.join("|") : v === null || v === undefined ? "" : String(v);
      return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const csv = [cols.join(","), ...shown.map((r) => cols.map((c) => cell(c === "chain" ? NETWORKS[r.chain].label : r[c])).join(","))].join("\n");
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([csv], { type: "text/csv" }));
    a.download = `adapterscan-projects-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(a.href);
  }

  const visible = shown.slice(page * PAGE, (page + 1) * PAGE);
  return (
    <>
      <div className="row spread wrap" style={{ marginBottom: 8, alignItems: "flex-end", gap: 10 }}>
        <div>
          <div className="section-label" style={{ margin: "0 0 2px" }}>Projects</div>
          <span className="t2 small">{rows ? `${shown.length.toLocaleString("en-US")} of ${rows.length.toLocaleString("en-US")}` : "…"} collections and contracts with identities</span>
        </div>
        <div className="row wrap" style={{ gap: 8 }}>
          <input className="input" style={{ width: 200 }} placeholder="Name or address" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search projects" />
          <div style={{ width: 180 }}>
            <MultiSelect options={STANDARD_NAMES} values={standards} onChange={setStandards} placeholder="Any standard" render={(n) => <StandardBadge name={n} />} floating />
          </div>
          <div style={{ width: 200 }}>
            <MultiSelect options={REGISTRATION_KINDS} values={registration} onChange={setRegistration} placeholder="Any registration" render={(k) => REGISTRATION_LABEL[k]} floating />
          </div>
          <label className="row" style={{ gap: 6, fontSize: 12.5 }}><input type="checkbox" checked={active} onChange={(e) => setActive(e.target.checked)} /> Active in window</label>
          <button className="btn btn-sm" disabled={!rows || shown.length === 0} onClick={exportCsv}>Export CSV</button>
        </div>
      </div>
      <div className="card card-table table-scroll">
        <table className="table">
          <thead>
            <tr>
              <th><Tip tip={`Tick projects to draw them on the chart above, up to ${MAX_COMPARE} at once. One shows its growth against the whole; two or more compare.`}>Chart</Tip></th>
              {head("name", "Project")}
              {allChains && <th>Chain</th>}
              <th>Standard</th>
              {head("identities", "Identities", "td-right")}
              {head("registered", "Registered", "td-right")}
              {head("verifiedWallets", <Tip tip="Agents whose operating wallet is verified both ways: the profile names the wallet and the wallet points back.">Verified wallets</Tip>, "td-right")}
              {head("attestations", "Attestations", "td-right")}
              {head("ratingAverage", "Rating", "td-right")}
              {head("stars", "Stars", "td-right")}
              {head("firstSeen", "First seen")}
              {head("lastEvent", "Last event")}
            </tr>
          </thead>
          <tbody>
            {visible.map((r) => {
              const href = `${explorerOriginFor(r.chain)}/address/${r.address}`;
              const key = `${r.chain}:${r.address}`;
              const on = compared.has(key);
              const color = on ? COMPARE_COLORS[compare.findIndex((c) => pickKey(c) === key) % COMPARE_COLORS.length] : undefined;
              return (
                <tr key={key} className={on ? "is-compared" : undefined}>
                  <td>
                    <label className="compare-toggle" title={!on && full ? `Up to ${MAX_COMPARE} projects on the chart - remove one first` : on ? "On the chart" : "Draw on the chart"}>
                      <input type="checkbox" checked={on} disabled={!on && full} onChange={() => onToggleCompare({ chain: r.chain, address: r.address })} aria-label={`Compare ${r.name ?? r.address}`} />
                      {on && <span className="chart-swatch" style={{ background: color }} />}
                    </label>
                  </td>
                  <td>
                    <a className="row" style={{ gap: 8 }} href={href}>
                      {r.image ? <img className="avatar-img" src={r.image} alt="" width={24} height={24} style={{ width: 24, height: 24 }} /> : <span className="search-item-addr" aria-hidden>@</span>}
                      <span style={{ display: "grid", lineHeight: 1.25 }}>
                        <span style={{ fontWeight: 600 }}>{r.name ?? `${r.address.slice(0, 8)}…${r.address.slice(-4)}`}</span>
                        {r.name && <span className="mono t3" style={{ fontSize: 11 }}>{r.address.slice(0, 8)}…{r.address.slice(-4)}</span>}
                      </span>
                    </a>
                  </td>
                  {allChains && <td><span className="badge badge-outline" style={{ gap: 5 }}><ChainIcon id={r.chain} size={13} />{NETWORKS[r.chain].label}</span></td>}
                  <td><span className="row wrap" style={{ gap: 4 }}>{r.standards.map((s) => <StandardBadge key={s} name={s} />)}</span></td>
                  <td className="td-right num">{r.identities.toLocaleString("en-US")}</td>
                  <td className="td-right num">{r.registered.toLocaleString("en-US")}{r.identities > 0 && <span className="t3 small"> · {Math.round((r.registered / r.identities) * 100)}%</span>}</td>
                  <td className="td-right num">{r.verifiedWallets ? <>{fmt(r.verifiedWallets)}{r.identities > 0 && <span className="t3 small"> · {r.verifiedWallets / r.identities < 0.005 ? "<1%" : `${Math.round((r.verifiedWallets / r.identities) * 100)}%`}</span>}</> : <span className="t3">0</span>}</td>
                  <td className="td-right num">{r.attestations.toLocaleString("en-US")}{r.attesters > 0 && <span className="t3 small"> · {fmt(r.attesters)} {r.attesters === 1 ? "attester" : "attesters"}</span>}</td>
                  <td className="td-right num">{r.ratingAverage === null ? <span className="t3">—</span> : <>{Math.round(r.ratingAverage)}<span className="t3 small"> · {fmt(r.ratings)}</span></>}</td>
                  <td className="td-right num">{r.stars ? fmt(r.stars) : <span className="t3">0</span>}</td>
                  <td className="small t2">{r.firstSeen ? fmtDay(r.firstSeen) : "—"}</td>
                  <td className="small t2" title={r.lastEvent ? new Date(r.lastEvent * 1000).toUTCString() : ""}>{r.lastEvent ? ago(r.lastEvent) : "—"}</td>
                </tr>
              );
            })}
            {!rows && <SkeletonRows widths={Array.from({ length: allChains ? 12 : 11 }, (_, i) => (i === 0 ? 70 : 45))} rows={6} />}
            {rows && shown.length === 0 && <tr className="is-static"><td colSpan={allChains ? 12 : 11}><Empty kind={rows.length === 0 ? "none" : "search"}>{rows.length === 0 ? "No projects yet." : "Nothing matches these filters."}</Empty></td></tr>}
          </tbody>
        </table>
      </div>
      <div className="row" style={{ marginTop: 10, justifyContent: "flex-end" }}>
        <Pager offset={page * PAGE} limit={PAGE} total={shown.length} onChange={(o) => setPage(o / PAGE)} />
      </div>
    </>
  );
}

function fmtDay(ts: number): string {
  return new Date(ts * 1000).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric", timeZone: "UTC" });
}
function ago(ts: number): string {
  const s = Math.max(0, Math.floor(Date.now() / 1000) - ts);
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  if (s < 30 * 86400) return `${Math.floor(s / 86400)} d ago`;
  return fmtDay(ts);
}
