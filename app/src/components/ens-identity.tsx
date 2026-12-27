import { useState } from "react";
import { Badge, Section } from "./ui";
import { EnsRecords } from "./ens-records";
import { useApp } from "../lib/app-state";
import type { Identity } from "../lib/api";
import { ensWhoisUrl } from "../lib/ens";

/**
 * What a profile says about the ENS name it is bound to (the indexer's ens.ts reads it).
 *
 * An agent bound to a name's token goes where the token goes, and there are four ways the token
 * stops being anyone's while the name carries on: the name migrated to ENSv2 (stranded), it was
 * wrapped after binding (wrapped), its permissions changed (reminted), or it lapsed (expired).
 * The adapter has no rebind, so the way back is to register the name again - a new agent, on
 * the token the name has now. Whoever owns the name is the one who can, and is told so.
 */
type Ens = NonNullable<Identity["ens"]>;

const WHY: Record<Exclude<Ens["state"], "ok">, { badge: string; tip: string; body: (name: string) => string }> = {
  stranded: {
    badge: "stranded by ENSv2",
    tip: "The name moved to ENSv2. Its old token, the one this agent is bound to, was locked away for good.",
    body: (name) => `${name} moved to ENSv2, and the token this agent is bound to was locked away when it did. The agent can't follow the name.`,
  },
  reminted: {
    badge: "token replaced",
    tip: "Permissions on the name changed, which gave the name a new token. This agent is bound to the old one.",
    body: (name) => `Permissions on ${name} changed, which gave the name a new token. This agent is bound to the old one, and that one is gone.`,
  },
  wrapped: {
    badge: "held by the wrapper",
    tip: "The name was wrapped after this agent was bound, so the NameWrapper holds the token it is bound to.",
    body: (name) => `${name} was wrapped after this agent was bound, so the NameWrapper contract holds the token it's bound to. Unwrapping the name gives control back.`,
  },
  expired: {
    badge: "name expired",
    tip: "The name has lapsed, so the token this agent is bound to has no owner.",
    body: (name) => `${name} has expired, so the token this agent is bound to has no owner.`,
  },
};

/** Why nobody controls a name's agent, as a badge. Nothing for a name somebody does. */
export function EnsStateBadge({ state }: { state: Ens["state"] }) {
  return state === "ok" ? null : <Badge tone="warn" tip={WHY[state].tip}>{WHY[state].badge}</Badge>;
}

/** Beside the token on the profile: the name, and a badge when nobody controls its token. */
export function EnsTag({ ens }: { ens: Ens }) {
  if (!ens.name) return null;
  return (
    <>
      <a className="agent-link" href={ensWhoisUrl(ens.name)} target="_blank" rel="noopener noreferrer">{ens.name}</a>
      {ens.state !== "ok" && <Badge tone="warn" tip={WHY[ens.state].tip}>{WHY[ens.state].badge}</Badge>}
    </>
  );
}

/** At the top of the profile of an agent nobody controls: why, and for the name's owner, the way back. */
export function EnsOrphanNotice({ id }: { id: Identity }) {
  const { signer, navigate } = useApp();
  const ens = id.ens;
  if (!ens || ens.state === "ok" || !ens.name) return null;
  const name = ens.name;
  const yours = !!signer && !!ens.current && ens.current.owner === signer.address.toLowerCase();
  return (
    <div className="callout callout-warn" style={{ marginBottom: 16 }}>
      <b>Nobody controls this agent.</b> {WHY[ens.state].body(name)}{" "}
      {yours ? (
        <>
          <b>You own {name}.</b> Register it again to get an agent you control. It's a new agent with a new ID; the reviews here stay with this one.
          <div className="row" style={{ marginTop: 10 }}>
            <button className="btn btn-primary" onClick={() => navigate(`/create?ens=${encodeURIComponent(name)}`)}>Register {name} again</button>
          </div>
        </>
      ) : ens.current ? (
        <>Whoever owns {name} can register it again as a new agent. Connect as its owner to do that here.</>
      ) : (
        <>Nobody owns {name} right now.</>
      )}
    </div>
  );
}

/** For whoever controls an ENS-bound agent: what would orphan it, and its details, which live in the name's records. */
export function EnsHolderSection({ id }: { id: Identity }) {
  const [open, setOpen] = useState(false);
  const ens = id.ens;
  if (!ens || ens.state !== "ok" || !ens.name) return null;
  return (
    <Section label={`${ens.name}'s records`}>
      <p className={`callout ${ens.version === 2 ? "callout-danger" : "callout-warn"}`} style={{ margin: "0 0 14px" }}>
        {ens.version === 2 ? (
          <><b>Orphan risk.</b> In ENSv2 changing who has permissions on the name gives it a new token ID - its agent registration will be lost. Selling or transferring the name is fine - the agent goes with it.</>
        ) : (
          <><b>Migrating {ens.name} to ENSv2 strands this agent.</b> The token it's bound to is locked away when the name migrates, and the agent can't be moved. After migrating you'd register the name again as a new agent.</>
        )}
      </p>
      {open ? (
        <EnsRecords name={ens.name} version={ens.version} registry={id.boundAddress} agentId={id.agentId ?? id.agentIds.at(-1) ?? null} />
      ) : (
        <div className="row">
          <button className="btn" onClick={() => setOpen(true)}>Edit records</button>
          <span className="hint">The agent's name, picture, description and endpoints are {ens.name}'s own text records.</span>
        </div>
      )}
    </Section>
  );
}
