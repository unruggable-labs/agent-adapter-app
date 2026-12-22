import { useEffect, useState } from "react";
import { ChainTag } from "../components/chains";
import { bindPath, TileImage, TokenTile, UnboundTile } from "../components/collections";
import { Badge, Pager, ProfileSkeleton, Stat } from "../components/ui";
import { api, NotFound } from "../lib/api";
import { useApp, useLive } from "../lib/app-state";
import { explorerAddressUrl, explorerName, STANDARD_NAMES } from "../lib/chain";
import { setSearchParams, usePageParam, useSearchParams } from "../lib/url";

/** Fills the last row at every width the tile grid has: 2 to 6 across (.tile-grid in design.css). */
const PAGE_SIZE = 60;
const loadingTiles = Array.from({ length: 12 }, (_, i) => <div key={i} className="tile is-loading" />);
/** Token bindings only: a collection's agents are its tokens, not its owner or admins. */
const TOKEN_STANDARDS = STANDARD_NAMES.filter((n) => !["ACCOUNT", "CONTRACT_OWNABLE", "CONTRACT_ADMIN"].includes(n));

/** What the grid shows: the collection's agents, every token it has, or the connected wallet's tokens. In the URL, so a view is a link. */
type Show = "agents" | "all" | "mine";

/**
 * One collection: what it says about itself, then its tokens that are agents, as pictures, newest
 * first. The header is /api/collection; the tokens page through /api/identities?bound=.
 *
 * `?show=all` shows every token instead, lowest id first, and `?show=mine` the connected wallet's:
 * the ones nobody has bound yet carry a Bind link to the create page, so a holder whose project
 * never built a way in has one here. Those page through /api/collection/<address>/tokens, where
 * the indexer keeps the collection's token list.
 */
export function CollectionPage({ chain, address }: { chain: string; address: string }) {
  const { navigate, signer } = useApp();
  const addr = address.toLowerCase();
  const [page, setPage] = usePageParam();
  const params = useSearchParams();
  const q = params.get("q") ?? "";
  const asked = params.get("show");
  const show: Show = asked === "all" || asked === "mine" ? asked : "agents";
  const setShow = (next: Show) => setSearchParams((p) => {
    if (next === "agents") p.delete("show");
    else p.set("show", next);
    p.delete("page");
    p.delete("sort"); // the two lists have different orders to offer
  });
  // The order, in the URL too. Agents come newest first and tokens lowest id first unless it says otherwise.
  const sortAsked = params.get("sort");
  const agentSort = sortAsked === "stars" || sortAsked === "tokenId" || sortAsked === "name" ? sortAsked : undefined;
  const tokenSort = sortAsked === "stars" || sortAsked === "name" ? sortAsked : undefined;
  const setSort = (next: string) => setSearchParams((p) => {
    if (next) p.set("sort", next);
    else p.delete("sort");
    p.delete("page");
  });
  const [typed, setTyped] = useState(q);
  useEffect(() => setTyped(q), [q, addr, chain]);
  useEffect(() => {
    if (typed.trim() === q) return;
    const timer = setTimeout(() => setSearchParams((p) => {
      if (typed.trim()) p.set("q", typed.trim());
      else p.delete("q");
      p.delete("page");
    }, "replace"), 250);
    return () => clearTimeout(timer);
  }, [typed, q, addr, chain]);
  const { data: c, status, error } = useLive(() => api.collection(addr, chain), [addr, chain]);
  const { data: agents, status: agentsStatus } = useLive(
    () => (show === "agents" ? api.identities({ bound: addr, chain: [chain], standard: TOKEN_STANDARDS, limit: PAGE_SIZE, offset: page * PAGE_SIZE, q: q || undefined, sort: agentSort }) : null),
    [addr, chain, page, q, show, agentSort],
  );
  const holder = show === "mine" ? signer?.address.toLowerCase() : undefined;
  const { data: every, status: everyStatus } = useLive(
    () => (show === "all" || (show === "mine" && holder) ? api.collectionTokens(addr, chain, { limit: PAGE_SIZE, offset: page * PAGE_SIZE, q: q || undefined, holder, sort: tokenSort }) : null),
    [addr, chain, page, q, show, holder, tokenSort],
  );

  if (!c && status === "loading") return <ProfileSkeleton />;
  if (!c)
    return (
      <div className="page">
        <p className="t2">
          {error instanceof NotFound ? "No agents are bound to this contract's tokens (yet)." : "Can't reach the indexer - retrying every few seconds."}{" "}
          <button className="btn btn-ghost" onClick={() => navigate("/collections")}>All collections</button>
        </p>
      </div>
    );

  const explorer = explorerAddressUrl(chain, c.address);
  // The create page, with this collection filled in: a holder adds a token id and signs.
  const bindHref = bindPath(c);
  // Every token can be shown where the indexer keeps the list (or is making it).
  const listing = c.listing ?? null;
  const listable = listing?.state === "listed" || listing?.state === "listing";
  const view: Show = listable ? show : "agents";
  const tokens = view === "agents" ? agents : every;
  const tokensStatus = view === "agents" ? agentsStatus : everyStatus;
  const needsWallet = view === "mine" && !signer;
  const me = signer?.address.toLowerCase();
  return (
    <div className="page page-wide fade-in">
      <div className="collection-head">
        <span className="collection-pic"><TileImage image={c.image} seed={c.address} /></span>
        <div style={{ minWidth: 0 }}>
          <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
            <h1 className="page-title" style={{ fontSize: 22 }}>{c.name}</h1>
            <ChainTag chain={c.chain} />
            <Badge>{c.standardName}</Badge>
          </div>
          {c.description && <p className="collection-desc">{c.description}</p>}
          <p className="hint" style={{ margin: "6px 0 0" }}>
            <a href={`/address/${c.address}`} onClick={(e) => { e.preventDefault(); navigate(`/address/${c.address}`); }} className="mono">{c.address}</a>
            {c.externalLink && <> · <a href={c.externalLink} target="_blank" rel="noreferrer">Website ↗</a></>}
            {explorer && <> · <a href={explorer} target="_blank" rel="noreferrer">{explorerName(chain)} ↗</a></>}
          </p>
        </div>
      </div>

      <div className="row" style={{ gap: 28, margin: "18px 0 16px" }}>
        {listing?.state === "listed" && <Stat n={listing.tokens.toLocaleString("en-US")} label={listing.tokens === 1 ? "token" : "tokens"} />}
        <Stat n={c.identities.toLocaleString("en-US")} label={c.identities === 1 ? "agent" : "agents"} />
        {c.stars !== undefined && <Stat n={c.stars.toLocaleString("en-US")} label={c.stars === 1 ? "star" : "stars"} />}
      </div>

      <div className="row wrap" style={{ gap: 12, marginBottom: 16 }}>
        <input className="input" type="search" aria-label="Search this collection" placeholder={view === "agents" ? "Search by name, token ID or ERC-8004 ID" : "Search by name or token ID"} style={{ maxWidth: 360 }} value={typed} onChange={(e) => setTyped(e.target.value)} />
        {q && <button className="btn btn-ghost btn-sm" onClick={() => setTyped("")}>Clear</button>}
        {q && tokens && <span className="hint" style={{ margin: 0 }}>{tokens.total.toLocaleString("en-US")} {tokens.total === 1 ? "match" : "matches"}</span>}
        <span style={{ flex: 1 }} />
        <select className="select" aria-label="Order" style={{ width: "auto" }} value={(view === "agents" ? agentSort : tokenSort) ?? ""} onChange={(e) => setSort(e.target.value)}>
          {view === "agents" && <option value="">Newest first</option>}
          {view !== "agents" && <option value="">By token ID</option>}
          <option value="stars">Most stars</option>
          <option value="name">By name</option>
          {view === "agents" && <option value="tokenId">By token ID</option>}
        </select>
        {listable && (
          <div className="seg" role="group" aria-label="Which tokens to show">
            <button className={view === "agents" ? "active" : ""} onClick={() => setShow("agents")}>Agents</button>
            <button className={view === "all" ? "active" : ""} onClick={() => setShow("all")}>All tokens</button>
            <button className={view === "mine" ? "active" : ""} onClick={() => setShow("mine")}>Yours</button>
          </div>
        )}
        <a className="btn" href={bindHref} title="Hold a token from this collection? Give it an agent profile." onClick={(e) => { e.preventDefault(); navigate(bindHref); }}>Bind your token</a>
      </div>
      {view !== "agents" && listing?.state === "listing" && (
        <p className="hint" style={{ margin: "0 0 12px" }}>Still reading this collection's tokens - {listing.tokens.toLocaleString("en-US")} so far.</p>
      )}
      {needsWallet ? (
        <div className="empty-icon">
          <svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M4 7.5A2.5 2.5 0 0 1 6.5 5H17a2 2 0 0 1 2 2v1" /><path d="M4 7.5V17a2.5 2.5 0 0 0 2.5 2.5H18a2 2 0 0 0 2-2V10a2 2 0 0 0-2-2H6.5A2.5 2.5 0 0 1 4 7.5Z" /><path d="M16 13.75h.01" />
          </svg>
          <span>Connect a wallet to see the tokens you hold here.</span>
        </div>
      )
        : !tokens && tokensStatus === "error" ? <div className="empty">Can't load this collection's {view === "agents" ? "agents" : "tokens"}. Retrying automatically.</div>
        : tokens?.total === 0 ? (
          <div className="empty">
            {q ? `No ${view === "agents" ? "agents" : "tokens"} match this search.`
              : view === "mine" ? "This wallet holds no tokens from this collection."
              : view === "all" ? "No tokens read yet."
              : "No agents in this collection yet."}
          </div>
        ) : (
          <div className="tile-grid">
            {view === "agents"
              ? agents ? agents.items.map((id) => <TokenTile key={id.ubid} id={id} />) : loadingTiles
              : every ? every.items.map((t) => t.identity
                ? <TokenTile key={t.tokenId} id={t.identity} />
                : <UnboundTile key={t.tokenId} t={t} collection={c} mine={!!me && t.holder === me} />) : loadingTiles}
          </div>
        )}
      {tokens && tokens.total > PAGE_SIZE && (
        <div className="row" style={{ marginTop: 14, justifyContent: "flex-end" }}>
          <Pager offset={page * PAGE_SIZE} limit={PAGE_SIZE} total={tokens.total} onChange={(o) => setPage(o / PAGE_SIZE)} />
        </div>
      )}
    </div>
  );
}
