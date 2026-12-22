import { useState } from "react";
import type { CollectionRow, CollectionToken, Identity } from "../lib/api";
import { useApp } from "../lib/app-state";
import { displayName, plural, shortTokenId } from "../lib/chain";
import { ChainTag } from "./chains";
import { markBackground, registrationOf, RegistrationMark } from "./ui";

/** Where a collection's page is. A contract is a collection on one chain, so the chain is in the path. */
export const collectionPath = (c: { chain: string; address: string }) => `/collection/${c.chain}/${c.address}`;

/** A square picture that fills its tile, or the seed's mark where there is none (or it won't load).
 *  The square pulses until the picture arrives, then the picture fades in over it. */
export function TileImage({ image, seed }: { image: string | null | undefined; seed: string }) {
  // Which picture finished, and how: a new picture is loading until it says otherwise.
  const [done, setDone] = useState<{ src: string; ok: boolean } | null>(null);
  const state = done && done.src === image ? (done.ok ? "loaded" : "broken") : "loading";
  if (!image || state === "broken") return <span className="tile-img" aria-hidden style={{ background: markBackground(seed) }} />;
  return (
    <span className={`tile-img tile-img-frame${state === "loading" ? " is-pulsing" : ""}`}>
      <img
        // A cached picture can finish before React attaches onLoad: check once it's in the page.
        ref={(el) => { if (el?.complete && el.naturalWidth > 0 && state === "loading") setDone({ src: image, ok: true }); }}
        className={state === "loaded" ? "is-loaded" : undefined}
        src={image}
        alt=""
        loading="lazy"
        onLoad={() => setDone({ src: image, ok: true })}
        onError={() => setDone({ src: image, ok: false })}
      />
    </span>
  );
}

/** A collection as a tile: its picture, name, chain and how many agents are bound to it. */
export function CollectionTile({ c }: { c: CollectionRow }) {
  const { navigate } = useApp();
  return (
    <a
      className="tile"
      href={collectionPath(c)}
      onClick={(e) => {
        e.preventDefault();
        navigate(collectionPath(c));
      }}
    >
      <TileImage image={c.image} seed={c.address} />
      <span className="tile-body">
        <span className="tile-name" title={c.name}>{c.name}</span>
        <span className="row spread tile-meta">
          <span>{c.identities.toLocaleString("en-US")} {c.identities === 1 ? "agent" : "agents"}</span>
          <ChainTag chain={c.chain} bare />
        </span>
      </span>
    </a>
  );
}

/** A token's identity as a tile: the token's picture, the agent's name, how it's registered. */
export function TokenTile({ id }: { id: Identity }) {
  const { navigate } = useApp();
  const href = `/identity/${id.ubid}`;
  const stars = id.reputation.stars;
  return (
    <a
      className="tile"
      href={href}
      onClick={(e) => {
        e.preventDefault();
        navigate(href);
      }}
    >
      <span className="tile-pic">
        <TileImage image={id.image} seed={id.ubid} />
        {/* Shown at zero too, with a hollow star: an empty count is an invitation to add the first. */}
        <span className="tile-stars num" role="img" aria-label={plural(stars, "star")} title={plural(stars, "star")}>
          {stars.toLocaleString("en-US")} <span aria-hidden>{stars > 0 ? "★" : "☆"}</span>
        </span>
      </span>
      <span className="tile-body">
        <span className="tile-name" title={displayName(id)}>{displayName(id)}</span>
        <span className="row spread tile-meta">
          {/* The name already carries the token id; this says how the agent exists. */}
          <span>{id.agentIds.length ? `ERC-8004 #${id.agentIds[id.agentIds.length - 1]}` : id.claimed ? "counterfactual" : `token #${shortTokenId(id.tokenId)}`}</span>
          <RegistrationMark r={registrationOf(id)} />
        </span>
      </span>
    </a>
  );
}

/** Where a token of a collection gets bound: the create page with the token filled in. The standard
 *  goes with it - the same token under another standard would be a different record. */
export const bindPath = (c: { chain: string; address: string; standardName: string }, tokenId?: string) =>
  `/create?${new URLSearchParams({ chain: c.chain, address: c.address, standard: c.standardName, ...(tokenId !== undefined ? { tokenId } : {}) })}`;

/** A token nobody has bound yet: its picture, held back, and the way to bind it. */
export function UnboundTile({ t, collection, mine }: { t: CollectionToken; collection: CollectionRow; mine: boolean }) {
  const { navigate } = useApp();
  const href = bindPath(collection, t.tokenId);
  const name = t.name ?? `${collection.name} #${shortTokenId(t.tokenId)}`;
  return (
    <a
      className="tile tile-unbound"
      href={href}
      onClick={(e) => {
        e.preventDefault();
        navigate(href);
      }}
    >
      <span className="tile-pic">
        {/* Until its own picture has been read, the collection's stands in. */}
        <TileImage image={t.image ?? collection.image} seed={`${t.address}:${t.tokenId}`} />
        {mine && <span className="tile-flag">Yours</span>}
      </span>
      <span className="tile-body">
        <span className="tile-name" title={name}>{name}</span>
        <span className="row spread tile-meta">
          <span>Not bound yet</span>
          <span className="tile-bind">Bind</span>
        </span>
      </span>
    </a>
  );
}
