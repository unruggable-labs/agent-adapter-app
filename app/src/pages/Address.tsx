import { useState } from "react";
import { isAddress } from "viem";
import { EventDate, Ubid, Badge, ControllerCell, Pager, registrationOf, Section, StandardBadge, Spinner, Stat, StatusBadge, Tip, TypeBadge, UbidCell } from "../components/ui";
import { api, type Identity } from "../lib/api";
import { useApp, useLive } from "../lib/app-state";
import { usePageParam } from "../lib/url";
import { displayName, explorerAddressUrl, explorerName, fmt, HOME_ID, IS_HUB, plural, pluralise, STANDARD_NAMES } from "../lib/chain";
import { ChainTag } from "../components/chains";
import { collectionPath } from "../components/collections";

const BOUND_PAGE = 25;
/** Rows of each list on the address's answer, and of each page after it (queries.ts ADDRESS_PAGE). */
const LIST_PAGE = 25;
/** Everything but ACCOUNT: an address's own identity is shown under Agent, not among what is bound to it. */
const BOUND_STANDARDS = STANDARD_NAMES.filter((n) => n !== "ACCOUNT");
import { payloadPreview } from "./Attestations";

/**
 * Everything the registry knows about one address: whether it is an agent, which agent it
 * operates (and whether that link is verified both ways), what it holds or controls, what is bound
 * to it, and the statements it has made. One question to the indexer (/api/address), kept live:
 * it answers with the first page of each list and how many there are, and a later page of one
 * is asked for where lists are paged. Read-only; the actions live on the profiles.
 */
export function AddressPage({ address }: { address: string }) {
  const { navigate, overview } = useApp();
  const addr = address.toLowerCase();
  const { data, status } = useLive(() => (isAddress(addr) ? api.address(addr) : null), [addr]);
  // What is bound to this address can be a whole collection, so it pages through the identities endpoint.
  const [boundPage, setBoundPage] = usePageParam("bound"); // ?bound=3 pages what is bound here
  const boundOffset = boundPage * BOUND_PAGE;
  const { data: bound } = useLive(
    () => (isAddress(addr) && data && data.boundHereTotal > 0 ? api.identities({ bound: addr, standard: BOUND_STANDARDS, limit: BOUND_PAGE, offset: boundOffset }) : null),
    [addr, boundOffset, (data?.boundHereTotal ?? 0) > 0],
  );

  // An address can hold hundreds of bound tokens and make thousands of statements. The first page
  // of each comes with the address; ?held=2, ?named=2 and ?said=2 ask for a later one.
  const [heldPage, setHeldPage] = usePageParam("held");
  const [namedPage, setNamedPage] = usePageParam("named");
  const [saidPage, setSaidPage] = usePageParam("said");
  const operatesUbid = data?.operates?.identity.ubid;
  const { data: heldLater } = useLive(
    () => (isAddress(addr) && heldPage > 0 ? api.identities({ holder: addr, limit: LIST_PAGE, offset: heldPage * LIST_PAGE }) : null),
    [addr, heldPage],
  );
  const { data: namedLater } = useLive(
    () => (isAddress(addr) && namedPage > 0 ? api.identities({ wallet: addr, not: operatesUbid, limit: LIST_PAGE, offset: namedPage * LIST_PAGE }) : null),
    [addr, namedPage, operatesUbid],
  );
  const { data: saidLater } = useLive(
    () => (isAddress(addr) && saidPage > 0 ? api.attestations({ attester: addr, limit: LIST_PAGE, offset: saidPage * LIST_PAGE }) : null),
    [addr, saidPage],
  );

  if (!isAddress(addr)) return <div className="page"><p className="t2">That's not an address.</p></div>;

  // On the hub an address can be an agent on more than one chain: each one's own identity.
  const selves = data?.byChain?.flatMap((b) => (b.self ? [b.self] : [])) ?? (data?.self ? [data.self] : []);
  const self = data?.self ?? null;
  const operates = data?.operates ?? null;
  // Page one is the address's own answer; a later page is its own request, null while it loads.
  const namedBy = namedPage > 0 ? namedLater?.items ?? null : data?.namedBy ?? [];
  const namedTotal = data?.namedByTotal ?? data?.namedBy.length ?? 0;
  const holds = heldPage > 0 ? heldLater?.items ?? null : data?.holds ?? [];
  const holdsTotal = data?.holdsTotal ?? data?.holds.length ?? 0;
  const boundTotal = bound?.total ?? data?.boundHereTotal ?? 0;
  const rows = saidPage > 0 ? saidLater?.items ?? null : data?.statements ?? null;
  const saidTotal = data ? data.statementsTotal ?? data.statements.length : null;
  // The address on each chain's explorer: the chains it is on, or on the hub before it is on any, every chain the hub follows.
  const onChains = HOME_ID ? [HOME_ID] : data?.chains?.length ? data.chains : (overview?.chains?.map((c) => c.chain) ?? []);
  const explorers = onChains.flatMap((c) => {
    const url = explorerAddressUrl(c, addr);
    return url ? [{ chain: c, url }] : [];
  });
  const loading = !data && status === "loading";

  return (
    <div className="page fade-in">
      <div className="page-head wrap" style={{ gap: 12, alignItems: "center", marginBottom: 18 }}>
        <span className="addr-mark" aria-hidden>@</span>
        <div style={{ display: "grid", gap: 4, minWidth: 0, flex: 1 }}>
          <h1 className="page-title mono" style={{ fontSize: 16, overflowWrap: "anywhere" }}>{addr}</h1>
          <span className="row wrap" style={{ gap: 8 }}>
            <CopyAddress value={addr} />
            {explorers.map((e) => (
              <a key={e.chain} className="agent-link small" href={e.url} target="_blank" rel="noopener noreferrer">View on {explorerName(e.chain)}</a>
            ))}
          </span>
        </div>
      </div>

      <div className="stat-row" style={{ marginBottom: 18 }}>
        <Stat n={loading ? "…" : self ? "Yes" : "No"} label="is an agent" />
        <Stat n={loading ? "…" : operates ? (operates.verified ? "Yes" : "Claimed") : "No"} label="operating wallet of an agent" />
        <Stat n={loading ? "…" : holdsTotal} label={(holdsTotal === 1 ? "identity" : "identities") + " held or controlled"} />
        <Stat n={saidTotal ?? "…"} label={pluralise(saidTotal ?? 0, "statement") + " made"} />
      </div>

      {!data && status === "error" && <div className="empty">Can't reach the indexer - retrying every few seconds.</div>}

      <div className="stack">
        <Section label="Agent">
          {loading ? <Spinner /> : self ? (
            <IdentityTable rows={selves.map((id) => ({ id }))} />
          ) : (
            <p className="t2 small" style={{ margin: 0 }}>This address is not an agent.</p>
          )}
        </Section>

        <Section label="Operating wallet">
          {loading || !namedBy ? <Spinner /> : !operates && namedTotal === 0 ? (
            <p className="t2 small" style={{ margin: 0 }}>This address is not the operating wallet for any known agent.</p>
          ) : (
            <IdentityTable
              rows={[
                ...(operates && namedPage === 0 ? [{ id: operates.identity, link: (operates.verified ? "both" : "wallet-only") as LinkState }] : []),
                ...namedBy.map((id) => ({ id, link: "agent-only" as LinkState })),
              ]}
            />
          )}
          {namedTotal > LIST_PAGE && (
            <div className="row" style={{ marginTop: 10, justifyContent: "flex-end" }}>
              <Pager offset={namedPage * LIST_PAGE} limit={LIST_PAGE} total={namedTotal} onChange={(o) => setNamedPage(o / LIST_PAGE)} />
            </div>
          )}
        </Section>

        <Section label={`Holds or controls · ${fmt(holdsTotal)} ${holdsTotal === 1 ? "identity" : "identities"}`}>
          {loading || !holds ? <Spinner /> : holdsTotal === 0 ? (
            <p className="t2 small" style={{ margin: 0 }}>No tokens or contracts this address currently controls have agent identities.</p>
          ) : (
            <IdentityTable rows={holds.map((id) => ({ id, note: id.standard <= 4 ? "holds the token" : "owner" }))} />
          )}
          {holdsTotal > LIST_PAGE && (
            <div className="row" style={{ marginTop: 10, justifyContent: "flex-end" }}>
              <Pager offset={heldPage * LIST_PAGE} limit={LIST_PAGE} total={holdsTotal} onChange={(o) => setHeldPage(o / LIST_PAGE)} />
            </div>
          )}
        </Section>

        {boundTotal > 0 && (
          <Section label={`Bound to this address · ${fmt(boundTotal)} ${boundTotal === 1 ? "identity" : "identities"}`}>
            <p className="t2 small" style={{ margin: "0 0 8px" }}>
              This address is a contract that identities are bound to - a collection, or a contract controlled by its owner or admins.
              {bound?.items[0] && bound.items[0].standard <= 4 && (
                <> <a href={collectionPath({ chain: bound.items[0].chain, address: addr })} onClick={(e) => { e.preventDefault(); navigate(collectionPath({ chain: bound.items[0].chain, address: addr })); }}>See it as a collection →</a></>
              )}
            </p>
            {bound ? <IdentityTable rows={bound.items.map((id) => ({ id }))} /> : <Spinner />}
            <div className="row" style={{ marginTop: 10, justifyContent: "flex-end" }}>
              <Pager offset={boundOffset} limit={BOUND_PAGE} total={boundTotal} onChange={(o) => setBoundPage(o / BOUND_PAGE)} />
            </div>
          </Section>
        )}

        <Section label={`Statements made · ${saidTotal === null ? "…" : plural(saidTotal, "statement")}`}>
          {!rows ? <Spinner /> : saidTotal === 0 ? (
            <p className="t2 small" style={{ margin: 0 }}>This address has not attested to anything.</p>
          ) : (
            <div className="table-scroll">
              <table className="table clickable">
                <thead><tr>{IS_HUB && <th>Chain</th>}<th>Type</th><th>About</th><th>Payload</th><th className="td-right">Date / block</th><th>State</th></tr></thead>
                <tbody>
                  {rows.map((a) => {
                    const target = a.target ?? null;
                    return (
                      <tr key={a.attestationId} onClick={() => navigate(`/attestation/${a.attestationId}`)}>
                        {IS_HUB && <td><ChainTag chain={a.chain} /></td>}
                        <td><TypeBadge name={a.typeName} /></td>
                        <td>{target ? <span className="row" style={{ gap: 8 }}><UbidCell ubid={a.ubid} image={target.image} registration={registrationOf(target)} /><span className="t2 small">{displayName(target)}</span></span> : <Ubid value={a.ubid} />}</td>
                        <td className="mono t2" style={{ maxWidth: 260, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{payloadPreview(a)}</td>
                        <td className="td-right num"><div><EventDate timestamp={a.order.timestamp} /></div>{a.order.blockNumber}</td>
                        <td>{a.revoked ? <Badge tone="danger">revoked</Badge> : <Badge tone="ok">live</Badge>}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
          {(saidTotal ?? 0) > LIST_PAGE && (
            <div className="row" style={{ marginTop: 10, justifyContent: "flex-end" }}>
              <Pager offset={saidPage * LIST_PAGE} limit={LIST_PAGE} total={saidTotal ?? 0} onChange={(o) => setSaidPage(o / LIST_PAGE)} />
            </div>
          )}
        </Section>
      </div>
    </div>
  );
}

/** A small copy control for the address shown in full above it. */
function CopyAddress({ value }: { value: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button className="btn btn-ghost btn-sm" onClick={() => { navigator.clipboard.writeText(value); setCopied(true); setTimeout(() => setCopied(false), 900); }}>
      {copied ? "Copied" : "Copy address"}
    </button>
  );
}

/** How a wallet link stands between this address and an agent. */
type LinkState = "both" | "wallet-only" | "agent-only";

const LINK_TIP: Record<LinkState, string> = {
  both: "Verified both ways: this wallet points at the agent, and the agent names this wallet.",
  "wallet-only": "One way: this wallet points at the agent, but the agent does not name this wallet. Not verified.",
  "agent-only": "One way: the agent names this wallet, but this wallet has not pointed back. Not verified.",
};

/** Two arrows for a verified link, one arrow in the direction of the single claim. */
function LinkMark({ state }: { state: LinkState }) {
  const tone = state === "both" ? "var(--ok)" : "var(--warn)";
  return (
    <Tip tip={LINK_TIP[state]}>
      <svg width="18" height="14" viewBox="0 0 18 14" fill="none" stroke={tone} strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-label={LINK_TIP[state]}>
        {state !== "agent-only" && <path d="M2 4h13M12 1l3 3-3 3" />}
        {state !== "wallet-only" && <path d="M16 10H3M6 7l-3 3 3 3" />}
      </svg>
    </Tip>
  );
}

/** Identities as a table, in the identities page's columns, plus why each one is listed here. */
function IdentityTable({ rows }: { rows: { id: Identity; note?: string; tone?: string; link?: LinkState }[] }) {
  const { navigate } = useApp();
  const withNotes = rows.some((r) => r.note);
  const withLink = rows.some((r) => r.link);
  return (
    <div className="table-scroll">
      <table className="table clickable">
        <thead>
          <tr><th>UBID</th>{IS_HUB && <th>Chain</th>}<th>Standard</th><th>Controller</th><th>Registration</th>{withLink && <th><Tip tip="Whether the wallet link is confirmed from both sides. Either side alone is a claim.">Link</Tip></th>}{withNotes && <th>Why it's here</th>}</tr>
        </thead>
        <tbody>
          {rows.map(({ id, note, tone, link }) => (
            <tr key={id.ubid} onClick={() => navigate(`/identity/${id.ubid}`)}>
              <td><UbidCell ubid={id.ubid} image={id.image} registration={registrationOf(id)} /></td>
              {IS_HUB && <td><ChainTag chain={id.chain} /></td>}
              <td><StandardBadge id={id} /></td>
              <td><ControllerCell id={id} /></td>
              <td><StatusBadge id={id} /></td>
              {withLink && <td>{link && <LinkMark state={link} />}</td>}
              {withNotes && <td>{note && <Badge tone={tone ?? "outline"}>{note}</Badge>}</td>}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
