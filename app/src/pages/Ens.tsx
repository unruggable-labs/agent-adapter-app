import { useEffect, useMemo, useState } from "react";
import type { Address } from "viem";
import { EnsStateBadge } from "../components/ens-identity";
import { Avatar, Badge, Empty, EventDate, MultiSelect, Pager, Section, SkeletonRows, Spinner, StatusBadge } from "../components/ui";
import { api, type EnsState } from "../lib/api";
import { useApp, useLive } from "../lib/app-state";
import { fmt } from "../lib/chain";
import { ensWhoisUrl, ownedEnsNames, type OwnedEnsName } from "../lib/ens";
import { setSearchParams, usePageParam, useSearchParams } from "../lib/url";

type Agents = Awaited<ReturnType<typeof api.ensAgents>>;

const PAGE_SIZE = 25;
const STATES: EnsState[] = ["ok", "stranded", "wrapped", "reminted", "expired"];
const STATE_LABEL: Record<EnsState, string> = { ok: "Controlled", stranded: "Stranded by ENSv2", wrapped: "Held by the wrapper", reminted: "Token replaced", expired: "Name expired" };
const VERSIONS = ["ENSv1", "ENSv2"] as const;

/** Set or clear one query parameter, back to page one, without a history entry per change. */
function setParam(key: string, value: string) {
  setSearchParams((p) => {
    if (value) p.set(key, value);
    else p.delete(key);
    p.delete("page");
  }, "replace");
}

/**
 * ENS names as agents, in one place (it is where ens8004.xyz points now): the way into the
 * wizard, the connected wallet's own names with what each can do next, and every agent bound to
 * a name. On Ethereum only. The list is the indexer's (`/api/ens`): a name is one token on v1
 * and another on v2, and a subname's is in its parent's own contract, so "bound to ENS" is not
 * a filter on one collection - the indexer knows which tokens are names.
 *
 * The list is a page at a time and its filters are in the address bar (?status=all&version=2&q=nick).
 * With no `status` it is the agents somebody controls: one whose name was stranded or lapsed is
 * nobody's, and is shown when asked for.
 */
export function EnsPage() {
  const { signer, navigate } = useApp();
  const [page, setPage] = usePageParam();
  const params = useSearchParams();
  const asked = params.get("status");
  const states: EnsState[] = asked === null ? ["ok"] : asked === "all" ? [] : asked.split(",").filter((s): s is EnsState => (STATES as string[]).includes(s));
  const versions = VERSIONS.filter((v) => params.get("version") === v.slice(-1));
  const q = params.get("q") ?? "";
  const [typed, setTyped] = useState(q);
  // The box writes ?q a moment after typing stops, so each key isn't a request.
  useEffect(() => {
    if (typed.trim() === q) return;
    const t = setTimeout(() => setParam("q", typed.trim()), 250);
    return () => clearTimeout(t);
  }, [typed, q]);
  const { data, status } = useLive(
    () => api.ensAgents({ limit: PAGE_SIZE, offset: page * PAGE_SIZE, state: states, version: versions.length === 1 ? (Number(versions[0].slice(-1)) as 1 | 2) : undefined, q: q || undefined }),
    [page, states.join(","), versions.join(","), q],
  );
  const filtered = asked !== null || versions.length === 1 || q !== "";

  return (
    <div className="page fade-in">
      <div className="page-head">
        <h1 className="page-title">ENS agents</h1>
        <div className="row">
          <button className="btn btn-primary" onClick={() => navigate("/create?ens=")}>Register an ENS agent</button>
        </div>
      </div>
      <p className="page-sub">
        A .eth name can be an agent. Bind a name, set your agent profile, and build up your agent's reputation.
      </p>

      <Section label="Your names">
        {signer ? <YourNames owner={signer.address} /> : <Empty kind="wallet" height={120}>Connect a wallet to see your .eth names.</Empty>}
      </Section>

      <Section
        label="All ENS agents"
        actions={data && data.counts.ok + data.counts.orphaned > 0 ? <span className="t3 small">{fmt(data.counts.ok)} controlled · {fmt(data.counts.orphaned)} with nobody in control</span> : undefined}
      >
        <div className="row wrap" style={{ gap: 8, marginBottom: 12 }}>
          <input className="input" style={{ width: 200 }} placeholder="Filter by name" value={typed} onChange={(e) => setTyped(e.target.value)} aria-label="Filter by name" />
          <div style={{ width: 220 }}>
            <MultiSelect
              options={STATES}
              values={states}
              onChange={(v) => setParam("status", v.length === 0 ? "all" : v.length === 1 && v[0] === "ok" ? "" : STATES.filter((s) => v.includes(s)).join(","))}
              placeholder="Any status"
              render={(s) => STATE_LABEL[s]}
              floating
            />
          </div>
          <div style={{ width: 160 }}>
            <MultiSelect options={[...VERSIONS]} values={versions} onChange={(v) => setParam("version", v.length === 1 ? v[0].slice(-1) : "")} placeholder="Any ENS version" floating />
          </div>
          {data && asked === null && data.counts.orphaned > 0 && (
            <button className="agent-link small" onClick={() => setParam("status", "all")}>Show the {fmt(data.counts.orphaned)} nobody controls</button>
          )}
          {filtered && data && <span className="hint" style={{ margin: 0 }}>{fmt(data.total)} {data.total === 1 ? "match" : "matches"}</span>}
        </div>
        <div className="table-wrap">
          <table className="table clickable">
            <thead>
              <tr>
                <th>Name</th>
                <th>Registration</th>
                <th>ENS</th>
                <th className="td-center">Rating</th>
                <th className="td-center">Stars</th>
                <th>Created</th>
              </tr>
            </thead>
            <tbody>
              {data?.items.map(({ name, version, state, identity: id }) => (
                <tr key={id.ubid} onClick={() => navigate(`/identity/${id.ubid}`)}>
                  <td>
                    <span className="row" style={{ gap: 8 }}>
                      <Avatar seed={id.ubid} image={id.image} size={28} />
                      <a className="agent-link" href={ensWhoisUrl(name)} target="_blank" rel="noopener noreferrer" onClick={(e) => e.stopPropagation()}><b>{name}</b></a>
                      <EnsStateBadge state={state} />
                    </span>
                  </td>
                  <td><StatusBadge id={id} /></td>
                  <td><Badge>{version === 2 ? "ENSv2" : "ENSv1"}</Badge></td>
                  <td className="td-center num">{id.reputation.ratingAverage === null ? <span className="t3">—</span> : id.reputation.ratingAverage.toFixed(0)}</td>
                  <td className="td-center num">{id.reputation.stars ? fmt(id.reputation.stars) : <span className="t3">0</span>}</td>
                  <td><EventDate timestamp={id.created?.timestamp} recent /></td>
                </tr>
              ))}
              {!data && status === "loading" && <SkeletonRows widths={[0, 40, 20, 15, 15, 30]} rows={8} />}
              {!data && status === "error" && (
                <tr className="is-static"><td colSpan={6}><Empty kind="offline">Can't reach the indexer - retrying every few seconds.</Empty></td></tr>
              )}
              {data && data.total === 0 && (
                <tr className="is-static"><td colSpan={6}><Empty kind={filtered ? "search" : "none"}>{filtered ? "Nothing matches these filters." : "No ENS names are agents yet."}</Empty></td></tr>
              )}
            </tbody>
          </table>
        </div>
        <div className="row" style={{ justifyContent: "flex-end", marginTop: 10 }}>
          <Pager offset={page * PAGE_SIZE} limit={PAGE_SIZE} total={data?.total ?? 0} onChange={(o) => setPage(o / PAGE_SIZE)} />
        </div>
      </Section>
    </div>
  );
}

/** The connected wallet's names: the ones with an agent link to it, the rest to the wizard. */
function YourNames({ owner }: { owner: Address }) {
  const { navigate } = useApp();
  const [found, setFound] = useState<{ names: OwnedEnsName[]; more: boolean } | "failed" | null>(null);
  // The live agent for each of these names, asked for by name: the list below is only a page.
  const asked = found && found !== "failed" ? found.names.map((n) => n.name).join(",") : "";
  const { data: theirs } = useLive(() => (asked ? api.ensAgents({ names: asked.split(","), state: ["ok"], limit: 200 }) : Promise.resolve(null)), [asked]);
  const byName = useMemo(() => {
    const out = new Map<string, Agents["items"][number]>();
    for (const i of theirs?.items ?? []) if (!out.has(i.name)) out.set(i.name, i);
    return out;
  }, [theirs]);
  useEffect(() => {
    let cancelled = false;
    setFound(null);
    ownedEnsNames(owner)
      .then((r) => !cancelled && setFound(r))
      .catch(() => !cancelled && setFound("failed"));
    return () => {
      cancelled = true;
    };
  }, [owner]);

  if (!found) return <p className="hint" style={{ margin: 0 }}><Spinner /> finding your names…</p>;
  if (found === "failed") return <Empty kind="offline" height={120}>Couldn't load your names. You can still type one on the create page.</Empty>;
  if (found.names.length === 0) return <Empty height={120}>This wallet holds no .eth names.</Empty>;
  return (
    <>
      <div className="name-list">
        {found.names.map((n) => {
          const agent = byName.get(n.name);
          return (
            <div key={n.name} className="name-row is-static">
              <span className="row" style={{ gap: 8, minWidth: 0 }}>
                <a className="name-row-name agent-link" href={ensWhoisUrl(n.name)} target="_blank" rel="noopener noreferrer">{n.name}</a>
                {n.where ? <Badge>{n.where}</Badge> : <Badge tone="warn" tip="An unwrapped subname on ENSv1 has no token behind it, so there's nothing to bind.">No token</Badge>}
              </span>
              {agent ? (
                <button className="btn btn-ghost btn-sm" onClick={() => navigate(`/identity/${agent.identity.ubid}`)}>View agent →</button>
              ) : n.where ? (
                <button className="btn btn-sm" onClick={() => navigate(`/create?ens=${encodeURIComponent(n.name)}`)}>Register as agent</button>
              ) : null}
            </div>
          );
        })}
      </div>
      {found.more && <p className="hint" style={{ margin: "6px 0 0" }}>That's the first {found.names.length}. If yours isn't here, type it on the create page.</p>}
    </>
  );
}
