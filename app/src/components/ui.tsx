import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { Identity } from "../lib/api";
import { controlLine, displayName, fmt, scanAgentUrl, shortHex, shortTokenId } from "../lib/chain";
import { setSearchParams, useSearchParams } from "../lib/url";

/** The identity's picture: its NFT image (or agent card image) when it has one, else a mark
 *  derived from the UBID - the same identity renders the same face everywhere, forever. An
 *  image that fails to load falls back to the mark rather than a broken frame. */
export function Avatar({ seed, image, size = 26 }: { seed: string; image?: string | null; size?: number }) {
  const [broken, setBroken] = useState(false);
  if (image && !broken) {
    return <img className="avatar-img" src={image} alt="" width={size} height={size} style={{ width: size, height: size }} onError={() => setBroken(true)} />;
  }
  return (
    <span
      aria-hidden
      style={{
        width: size,
        height: size,
        borderRadius: "38%",
        flexShrink: 0,
        display: "inline-block",
        background: markBackground(seed),
        boxShadow: "inset 0 0 0 1px rgba(0,0,0,0.08)",
      }}
    />
  );
}

/** The mark's gradient for a seed: the same seed, the same colours, wherever it is drawn. */
export function markBackground(seed: string): string {
  const a = parseInt(seed.slice(2, 8) || "0", 16);
  const b = parseInt(seed.slice(8, 14) || "0", 16);
  const h1 = a % 360;
  const h2 = (h1 + 50 + (b % 90)) % 360;
  const angle = (a + b) % 360;
  return `linear-gradient(${angle}deg, hsl(${h1} 72% 58%), hsl(${h2} 70% 42%))`;
}

/**
 * Hover tooltip. Fixed-position so it never clips inside scroll containers, and measured after
 * render so it can stay on screen: it flips below the trigger when there isn't room above, and
 * its centre is clamped to the viewport so a pill near an edge doesn't push the bubble off it.
 */
export function Tip({ tip, children }: { tip: string; children: ReactNode }) {
  const [anchor, setAnchor] = useState<DOMRect | null>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  const bubble = useRef<HTMLSpanElement | null>(null);

  useLayoutEffect(() => {
    if (!anchor || !bubble.current) {
      setPos(null);
      return;
    }
    const GAP = 8;
    const b = bubble.current.getBoundingClientRect();
    // Above by default; below when the bubble wouldn't fit between the trigger and the top.
    const fitsAbove = anchor.top >= b.height + GAP;
    const top = fitsAbove ? anchor.top - GAP - b.height : anchor.bottom + GAP;
    // `left` is the bubble's centre (it is translated -50%), so clamp by half its width.
    const half = b.width / 2;
    const centre = anchor.left + anchor.width / 2;
    const left = Math.min(Math.max(centre, GAP + half), window.innerWidth - GAP - half);
    setPos({ left, top });
  }, [anchor, tip]);

  return (
    <span
      style={{ display: "inline-flex", cursor: "help" }}
      onMouseEnter={(e) => setAnchor((e.currentTarget as HTMLElement).getBoundingClientRect())}
      onMouseLeave={() => setAnchor(null)}
    >
      {children}
      {anchor && (
        <span
          ref={bubble}
          className="tip-bubble"
          // Rendered off-view for one frame so it can be measured before being placed.
          style={pos ? { left: pos.left, top: pos.top } : { left: -9999, top: 0 }}
        >
          {tip}
        </span>
      )}
    </span>
  );
}

export function Badge({ tone = "", tip, children }: { tone?: string; tip?: string; children: ReactNode }) {
  const badge = <span className={`badge ${tone ? `badge-${tone}` : ""}`}>{children}</span>;
  return tip ? <Tip tip={tip}>{badge}</Tip> : badge;
}

/** Dates are block times, displayed consistently in UTC; never guess a missing date. */
/** A block's time, in UTC. `recent` says "14 minutes ago" for the first day, with the date on hover. */
export function EventDate({ timestamp, recent = false }: { timestamp?: number | null; recent?: boolean }) {
  if (timestamp == null) return <span className="t3 small" title="The indexer is still fetching this block's timestamp">Date pending</span>;
  const date = new Date(timestamp * 1000);
  const full = `${date.toLocaleString("en-GB", { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", timeZone: "UTC" })} UTC`;
  const age = Math.floor(Date.now() / 1000) - timestamp;
  if (recent && age < 86400) {
    const m = Math.floor(age / 60), h = Math.floor(age / 3600);
    const text = age < 60 ? "Just now" : h < 1 ? `${m} ${m === 1 ? "minute" : "minutes"} ago` : `${h} ${h === 1 ? "hour" : "hours"} ago`;
    return <time className="small" dateTime={date.toISOString()} title={full}>{text}</time>;
  }
  return <time className="small" dateTime={date.toISOString()} title="Block time (UTC)">{full}</time>;
}

export function Addr({ value, n = 10 }: { value: string; n?: number }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      className="addr"
      title={value}
      onClick={(e) => {
        e.stopPropagation();
        navigator.clipboard.writeText(value);
        setCopied(true);
        setTimeout(() => setCopied(false), 900);
      }}
    >
      {copied ? "copied" : shortHex(value, n)}
    </button>
  );
}

/** Keep the identifier compact; copying always uses the complete UBID. */
export function Ubid({ value }: { value: string }) {
  const [status, setStatus] = useState<"idle" | "copied" | "error">("idle");
  const timer = useRef<ReturnType<typeof setTimeout>>();
  useEffect(() => () => clearTimeout(timer.current), []);
  const label = status === "copied" ? "UBID copied" : status === "error" ? "Could not copy UBID. Try again." : "Copy UBID";
  return (
    <button type="button" className="ubid" title={label} aria-label={label}
      onKeyDown={(e) => e.stopPropagation()}
      onClick={async (e) => {
        e.preventDefault();
        e.stopPropagation();
        try {
          await navigator.clipboard.writeText(value);
          setStatus("copied");
        } catch {
          setStatus("error");
        }
        clearTimeout(timer.current);
        timer.current = setTimeout(() => setStatus("idle"), 1500);
      }}>
      <span>{shortHex(value, 10)}</span>
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        {status === "copied" ? <path d="m5 12 4 4L19 6" /> : <><rect x="8" y="8" width="12" height="12" rx="2" /><path d="M16 8V4a1 1 0 0 0-1-1H4a1 1 0 0 0-1 1v11a1 1 0 0 0 1 1h4" /></>}
      </svg>
    </button>
  );
}

/** How an identity exists, at a glance. */
export type Registration = "onchain" | "claim" | "none";

export function registrationOf(id: Identity): Registration {
  return id.agentIds.length ? "onchain" : id.claimed ? "claim" : "none";
}

/** The live ERC-8004 agent: the newest registration. Null when none was minted. */
export function liveAgentId(id: Identity): string | null {
  return id.agentId ?? id.agentIds[id.agentIds.length - 1] ?? null;
}

/** Agent ids a later registration of the same token superseded. They're in the history, not the profile. */
export function supersededAgentIds(id: Identity): string[] {
  return id.supersededAgentIds ?? id.agentIds.slice(0, -1);
}

const REGISTRATION_TIP: Record<Registration, string> = {
  onchain: "On-chain: an ERC-8004 agent is minted on the shared registry for this identity.",
  claim: "Counterfactual: claimed in the event log only, nothing minted. Same UBID either way.",
  none: "Not claimed: settings were made for this token, but nobody has registered it or made a counterfactual claim.",
};

/** A small mark for the registration state: a solid chain link for on-chain, a dashed ring
 *  for a counterfactual claim, a faint dotted ring for unclaimed. Same everywhere it appears. */
export function RegistrationMark({ r }: { r: Registration }) {
  return (
    <Tip tip={REGISTRATION_TIP[r]}>
      <svg className={`reg-mark reg-${r}`} viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-label={REGISTRATION_TIP[r]}>
        {r === "onchain" ? (
          <>
            <path d="M6.6 9.4a2.6 2.6 0 0 0 3.7 0l2-2a2.6 2.6 0 0 0-3.7-3.7l-.9.9" />
            <path d="M9.4 6.6a2.6 2.6 0 0 0-3.7 0l-2 2a2.6 2.6 0 0 0 3.7 3.7l.9-.9" />
          </>
        ) : (
          <circle cx="8" cy="8" r="5.5" strokeDasharray={r === "claim" ? "3 2.4" : "1 2.6"} />
        )}
      </svg>
    </Tip>
  );
}

/** A UBID as a table cell: the identity's picture, its registration mark, and its short hash. */
export function UbidCell({ ubid, image, registration }: { ubid: string; image?: string | null; registration?: Registration }) {
  return (
    <span className="row" style={{ gap: 8 }}>
      <Avatar seed={ubid} image={image} size={28} />
      {registration && <RegistrationMark r={registration} />}
      <Ubid value={ubid} />
    </span>
  );
}

/** One hue per controller standard, the same everywhere a standard is named. */
export const STANDARD_HUE: Record<string, string> = {
  ERC721: "blue",
  ERC1155: "pink",
  ERC6909: "orange",
  ERC1155F: "rose",
  ERC6909F: "lime",
  ACCOUNT: "slate",
  CONTRACT_OWNABLE: "violet",
  CONTRACT_ADMIN: "cyan",
};

/** One hue per attestation type, and the plain word the app uses for it. */
export const TYPE_HUE: Record<string, string> = {
  CONFIRM_ACCOUNT: "teal",
  STAR: "amber",
  RATING: "indigo",
  REVIEW: "sky",
  INTERACTION: "emerald",
};
export const TYPE_LABEL: Record<string, string> = {
  CONFIRM_ACCOUNT: "confirm account",
  STAR: "star",
  RATING: "rating",
  REVIEW: "comment",
  INTERACTION: "transaction",
};

/** The standard pill. Given an identity it explains the control relationship on hover;
 *  given just a name it is the bare pill. */
export function StandardBadge({ id, name }: { id?: Identity; name?: string }) {
  const standard = id?.standardName ?? name ?? "";
  const badge = <span className={`badge badge-hue-${STANDARD_HUE[standard] ?? "slate"}`}>{standard}</span>;
  return id ? <Tip tip={`This identity is ${controlLine(id)}.`}>{badge}</Tip> : badge;
}

/** The attestation-type pill, in the type's hue. */
export function TypeBadge({ name }: { name: string }) {
  return <span className={`badge badge-hue-${TYPE_HUE[name] ?? "slate"}`}>{TYPE_LABEL[name] ?? name}</span>;
}

/** What controls an identity, as a table cell: the collection or account (its name when it has
 *  one, else the address) and the token id for token standards. */
export function ControllerCell({ id }: { id: Identity }) {
  const stripped = (id.agentName ?? displayName(id)).replace(/ #\S+$/u, "");
  return (
    <span style={{ display: "flex", flexDirection: "column", gap: 2, alignItems: "flex-start" }}>
      {/^(0x|Account 0x)/.test(stripped)
        ? <Addr value={id.boundAddress} n={8} />
        : <span style={{ fontWeight: 600 }}>{stripped}</span>}
      {id.standard < 5 && <span className="num t3 small">#{shortTokenId(id.tokenId)}</span>}
    </span>
  );
}

/** Prev/Next over a server-side page: "26-50 of 999". Renders nothing when everything fits on one page. */
export function Pager({ offset, limit, total, onChange }: { offset: number; limit: number; total: number; onChange: (offset: number) => void }) {
  if (total <= limit) return null;
  const last = Math.max(0, Math.ceil(total / limit) - 1) * limit;
  const at = Math.min(offset, last);
  return (
    <span className="row pager">
      <span className="hint num">
        {fmt(at + 1)}-{fmt(Math.min(at + limit, total))} of {fmt(total)}
      </span>
      <span className="row">
        <button className="btn btn-sm" disabled={at === 0} onClick={() => onChange(Math.max(0, at - limit))}>Prev</button>
        <button className="btn btn-sm" disabled={at >= last} onClick={() => onChange(at + limit)}>Next</button>
      </span>
    </span>
  );
}

/** What a list is ordered by, from the address bar (?sort=stars&dir=asc). No `sort` is the list's own order, newest first. */
export function useSort<K extends string>(keys: readonly K[]): { sort: K | undefined; dir: "asc" | "desc" | undefined } {
  const params = useSearchParams();
  const asked = params.get("sort");
  const dir = params.get("dir");
  return { sort: keys.find((k) => k === asked), dir: dir === "asc" || dir === "desc" ? dir : undefined };
}

/**
 * A column heading that orders the list. A click orders by it, the way round that column usually
 * goes (`first`); a click on the one in use turns it round. `by` is the `sort` the server takes;
 * leave it out for the column the list is in already (when it was made), which needs no `sort`.
 * The order is in the address bar, so it can be shared, and a change goes back to page one.
 */
export function SortTh({ by, first = "desc", className, children }: { by?: string; first?: "asc" | "desc"; className?: string; children: ReactNode }) {
  const params = useSearchParams();
  const on = (params.get("sort") ?? undefined) === by || (by === undefined && params.get("sort") === "created");
  const dir = on ? (params.get("dir") === "asc" ? "asc" : params.get("dir") === "desc" ? "desc" : first) : null;
  const click = () =>
    setSearchParams((p) => {
      const next = on ? (dir === "asc" ? "desc" : "asc") : first;
      if (by) p.set("sort", by);
      else p.delete("sort");
      if (next === first) p.delete("dir");
      else p.set("dir", next);
      p.delete("page");
    }, "replace");
  return (
    <th className={className} aria-sort={dir === "asc" ? "ascending" : dir === "desc" ? "descending" : undefined}>
      <button className={`th-sort${on ? " is-on" : ""}`} onClick={click}>
        {children}{dir && <span aria-hidden> {dir === "asc" ? "↑" : "↓"}</span>}
      </button>
    </th>
  );
}

const EMPTY_ICONS = {
  /** Nothing here yet: an empty tray. */
  none: <><path d="M3.5 13.5 6 5.5h12l2.5 8" /><path d="M3.5 13.5v4a1.5 1.5 0 0 0 1.5 1.5h14a1.5 1.5 0 0 0 1.5-1.5v-4h-5a3.5 3.5 0 0 1-7 0h-5Z" /></>,
  /** A search or filter that matched nothing. */
  search: <><circle cx="10.5" cy="10.5" r="6" /><path d="m15 15 5 5" /><path d="M8.5 10.5h4" /></>,
  /** Couldn't be loaded. */
  offline: <><path d="M7 18.5h10a4 4 0 0 0 1.2-7.8A6 6 0 0 0 8.3 7.6" /><path d="M5.6 9.9A4.5 4.5 0 0 0 7 18.5" /><path d="m4 4 16 16" /></>,
  /** Needs a wallet connected. */
  wallet: <><path d="M4 7.5A2.5 2.5 0 0 1 6.5 5H17a2 2 0 0 1 2 2v1" /><path d="M4 7.5V17a2.5 2.5 0 0 0 2.5 2.5H18a2 2 0 0 0 2-2V10a2 2 0 0 0-2-2H6.5A2.5 2.5 0 0 1 4 7.5Z" /><path d="M16 13.75h.01" /></>,
} as const;

/**
 * The one empty state: an icon above a line, in the middle of the space the content would take.
 * Every list, table, card or chart with nothing to show uses this - never a bare line of text.
 * `kind` says why it is empty: `none` (nothing yet), `search` (a search or filter matched
 * nothing), `offline` (it couldn't be loaded), `wallet` (a wallet has to be connected first).
 * `fill` is for one that stands on the page itself, not in a card: it takes the rest of the
 * window, so the line sits in the middle of the space under the page's controls.
 */
export function Empty({ kind = "none", children, height, fill }: { kind?: keyof typeof EMPTY_ICONS; children: ReactNode; height?: number; fill?: boolean }) {
  return (
    <div className={fill ? "empty empty-fill" : "empty"} style={height ? { minHeight: height } : undefined}>
      <svg viewBox="0 0 24 24" width="32" height="32" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{EMPTY_ICONS[kind]}</svg>
      <span>{children}</span>
    </div>
  );
}

export function Stat({ n, label }: { n: ReactNode; label: string }) {
  return (
    <div className="stat">
      <div className="stat-n">{typeof n === "number" ? fmt(n) : n}</div>
      <div className="stat-l">{label}</div>
    </div>
  );
}

export function Section({ label, children, actions }: { label: string; children: ReactNode; actions?: ReactNode }) {
  return (
    <div className="card">
      <div className="row spread" style={{ marginBottom: 10 }}>
        <div className="section-label" style={{ margin: 0 }}>{label}</div>
        {actions}
      </div>
      {children}
    </div>
  );
}

/** An identity's ERC-8004 agent ids, each linking out to its 8004Scan page in a new tab. Plain
 *  text on a network 8004Scan doesn't index. Clicks stop at the link so a clickable table row
 *  underneath doesn't also navigate. */
export function AgentIds({ ids, chain }: { ids: string[]; chain: string }) {
  return (
    <>
      {ids.map((agentId, i) => {
        const url = scanAgentUrl(chain, agentId);
        return (
          <span key={agentId}>
            {i > 0 && ", "}
            {url ? (
              <a className="agent-link" href={url} target="_blank" rel="noopener noreferrer" onClick={(e) => e.stopPropagation()}>
                #{agentId}
              </a>
            ) : (
              <>#{agentId}</>
            )}
          </span>
        );
      })}
    </>
  );
}

export function StatusBadge({ id }: { id: Identity }) {
  const live = liveAgentId(id);
  const superseded = supersededAgentIds(id);
  if (live !== null)
    return (
      <Badge tone="ok" tip={`Fully registered: a real agent was minted on the shared ERC-8004 registry with ID #${live}.${superseded.length ? ` It supersedes #${superseded.join(", #")} - the token was registered again, and the record follows the newest agent.` : ""}`}>
        <span className="dot" /> ERC-8004 <AgentIds ids={[live]} chain={id.chain} />
      </Badge>
    );
  if (id.claimed)
    return (
      <Badge tone="accent" tip="Counterfactual claim: the identity lives in the event log only.">
        <span className="dot" /> counterfactual
      </Badge>
    );
  return (
    <Badge tone="outline" tip="Not claimed: settings were made for this token, but nobody has registered it or made a counterfactual claim.">
      unclaimed
    </Badge>
  );
}

/**
 * A multi-select dropdown. The trigger reads as a select and summarises the choice; opening it
 * unfolds a checklist. In flow by default, so it works inside a scrolling dialog without being
 * clipped; `floating` drops the list over whatever is below instead, for a filter row above a
 * table, and closes it on a click anywhere else. An empty selection means "no filter" and the
 * caller words that via `placeholder`.
 */
export function MultiSelect<T extends string>({
  options,
  values,
  onChange,
  placeholder,
  render,
  floating = false,
}: {
  options: T[];
  values: T[];
  onChange: (next: T[]) => void;
  placeholder: string;
  /** How one option looks, in the list and in the summary. Defaults to the plain value. */
  render?: (v: T) => ReactNode;
  floating?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!floating || !open) return;
    const onDown = (e: MouseEvent) => {
      if (box.current && !box.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [floating, open]);
  const show = render ?? ((v: T) => v);
  const toggle = (v: T) => onChange(values.includes(v) ? values.filter((x) => x !== v) : options.filter((o) => o === v || values.includes(o)));
  return (
    <div className={`ms${open ? " is-open" : ""}${floating ? " ms-floating" : ""}`} ref={box}>
      <button type="button" className="select ms-trigger" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span className="row wrap" style={{ gap: 4, minWidth: 0 }}>
          {values.length === 0 ? <span className="t3">{placeholder}</span> : values.map((v) => <span key={v}>{show(v)}</span>)}
        </span>
        <span className="ms-caret" aria-hidden>▾</span>
      </button>
      {open && (
        <div className="ms-list" role="listbox" aria-multiselectable>
          {options.map((o) => {
            const on = values.includes(o);
            return (
              <label key={o} className={`ms-option${on ? " is-on" : ""}`}>
                <input type="checkbox" checked={on} onChange={() => toggle(o)} />
                {show(o)}
              </label>
            );
          })}
        </div>
      )}
    </div>
  );
}

/** A centred dialog for a task that would crowd the page it belongs to. Escape and a backdrop
 *  click both close it; the caller owns the open state. */
export function Modal({
  title,
  onClose,
  children,
  width,
}: {
  title: string;
  onClose: () => void;
  children: ReactNode;
  /** Override the default 460px when the content is wider than a form, like a grid of tiles. */
  width?: number;
}) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal fade-in" role="dialog" aria-modal="true" aria-label={title} style={width ? { maxWidth: width } : undefined} onClick={(e) => e.stopPropagation()}>
        <div className="row spread" style={{ marginBottom: 14 }}>
          <h2 className="h-section" style={{ margin: 0 }}>{title}</h2>
          <button className="btn btn-ghost btn-sm" onClick={onClose} aria-label="Close">✕</button>
        </div>
        {children}
      </div>
    </div>
  );
}

export function Callout({ tone = "", title, children }: { tone?: string; title?: string; children: ReactNode }) {
  return (
    <div className={`callout ${tone ? `callout-${tone}` : ""}`}>
      {title && <b>{title}</b>} {children}
    </div>
  );
}

export function Spinner() {
  return <span className="spinner" />;
}

/** Placeholder table rows: `widths` are per-column bar widths in percent (0 = an avatar-sized square). */
export function SkeletonRows({ widths, rows = 4 }: { widths: number[]; rows?: number }) {
  return (
    <>
      {Array.from({ length: rows }, (_, i) => (
        <tr key={i} className="skel-row" aria-hidden>
          {widths.map((w, j) => (
            <td key={j}>{w === 0 ? <span className="row" style={{ gap: 8 }}><Skeleton size={28} /><Skeleton w={70} /></span> : <Skeleton w={w} />}</td>
          ))}
        </tr>
      ))}
    </>
  );
}

/** The profile page's shape while the identity loads: picture, title, badges, then two cards. */
export function ProfileSkeleton() {
  return (
    <div className="page" aria-busy>
      <div className="row" style={{ gap: 16, marginTop: 40, marginBottom: 18, alignItems: "center" }}>
        <Skeleton size={72} />
        <div style={{ display: "grid", gap: 10, flex: 1 }}>
          <span className="row" style={{ gap: 8 }}><Skeleton w="180px" /><Skeleton w="90px" /><Skeleton w="60px" /></span>
          <Skeleton w="60%" />
        </div>
      </div>
      <div className="stack">
        <div className="card">
          <Skeleton w="80px" />
          <div className="row" style={{ gap: 32, marginTop: 16 }}>
            <Skeleton w="48px" /><Skeleton w="48px" /><Skeleton w="48px" />
          </div>
        </div>
        <div className="card">
          <Skeleton w="120px" />
          <div style={{ display: "grid", gap: 10, marginTop: 14 }}>
            <Skeleton w="90%" /><Skeleton w="70%" /><Skeleton w="80%" />
          </div>
        </div>
      </div>
    </div>
  );
}

/** A grey bar standing in for text that hasn't arrived. A bare number is a percentage, so a row
 *  of these keeps the real column rhythm and the table doesn't jump when the data lands.
 *  `size` renders the square-ish avatar placeholder instead of a text bar. */
export function Skeleton({ w = "100%", size }: { w?: number | string; size?: number }) {
  const style = size
    ? { width: size, height: size, borderRadius: "38%" }
    : { width: typeof w === "number" ? `${w}%` : w };
  return <span className="skel" style={style} />;
}
