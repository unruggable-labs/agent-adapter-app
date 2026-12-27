import { useEffect, useMemo, useState } from "react";
import type { Address } from "viem";
import { EnsStateBadge } from "../components/ens-identity";
import { Avatar, Badge, Empty, EventDate, Section, SkeletonRows, Spinner, StatusBadge } from "../components/ui";
import { api } from "../lib/api";
import { useApp, useLive } from "../lib/app-state";
import { fmt } from "../lib/chain";
import { ensWhoisUrl, ownedEnsNames, type OwnedEnsName } from "../lib/ens";

type Agents = Awaited<ReturnType<typeof api.ensAgents>>;

/**
 * ENS names as agents, in one place (it is where ens8004.xyz points now): the way into the
 * wizard, the connected wallet's own names with what each can do next, and every agent bound to
 * a name. On Ethereum only. The list is the indexer's (`/api/ens`): a name is one token on v1
 * and another on v2, and a subname's is in its parent's own contract, so "bound to ENS" is not
 * a filter on one collection - the indexer knows which tokens are names.
 */
export function EnsPage() {
  const { signer, navigate } = useApp();
  const { data, status } = useLive(() => api.ensAgents(), []);
  // The live agent for each name, to say which of your names already has one.
  const byName = useMemo(() => {
    const out = new Map<string, Agents["items"][number]>();
    for (const i of data?.items ?? []) if (i.state === "ok" && !out.has(i.name)) out.set(i.name, i);
    return out;
  }, [data]);

  return (
    <div className="page fade-in">
      <div className="page-head">
        <h1 className="page-title">ENS names</h1>
        <div className="row">
          <button className="btn btn-primary" onClick={() => navigate("/create?ens=")}>Bind an ENS name</button>
        </div>
      </div>
      <p className="page-sub">
        A .eth name can be an agent. Bind a name, set your agent profile, and build up your agent's reputation.
      </p>

      <Section label="Your names">
        {signer ? <YourNames owner={signer.address} byName={byName} /> : <Empty kind="wallet" height={120}>Connect a wallet to see your .eth names.</Empty>}
      </Section>

      <Section
        label="ENS agents"
        actions={data && data.items.length > 0 ? <span className="t3 small">{fmt(data.counts.ok)} controlled · {fmt(data.counts.orphaned)} with nobody in control</span> : undefined}
      >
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
              {!data && status !== "error" && <SkeletonRows widths={[0, 40, 20, 15, 15, 30]} rows={8} />}
              {!data && status === "error" && (
                <tr className="is-static"><td colSpan={6}><Empty kind="offline">Can't reach the indexer - retrying every few seconds.</Empty></td></tr>
              )}
              {data && data.items.length === 0 && (
                <tr className="is-static"><td colSpan={6}><Empty>No ENS names are agents yet.</Empty></td></tr>
              )}
            </tbody>
          </table>
        </div>
      </Section>
    </div>
  );
}

/** The connected wallet's names: the ones with an agent link to it, the rest to the wizard. */
function YourNames({ owner, byName }: { owner: Address; byName: Map<string, Agents["items"][number]> }) {
  const { navigate } = useApp();
  const [found, setFound] = useState<{ names: OwnedEnsName[]; more: boolean } | "failed" | null>(null);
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
                <button className="btn btn-sm" onClick={() => navigate(`/create?ens=${encodeURIComponent(n.name)}`)}>Bind</button>
              ) : null}
            </div>
          );
        })}
      </div>
      {found.more && <p className="hint" style={{ margin: "6px 0 0" }}>That's the first {found.names.length}. If yours isn't here, type it on the create page.</p>}
    </>
  );
}
