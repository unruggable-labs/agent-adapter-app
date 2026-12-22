import { useEffect, useState } from "react";
import { Empty, EventDate, Addr, Badge, ControllerCell, Modal, MultiSelect, Pager, registrationOf, SkeletonRows, Spinner, StandardBadge, Tip, TYPE_HUE, TypeBadge, UbidCell } from "../components/ui";
import type { Hex } from "viem";
import { adapterOf, api, type AttestationRow } from "../lib/api";
import { ChainFilter, ChainTag, useChainParam } from "../components/chains";
import { useApp, useLive, settle } from "../lib/app-state";
import { setSearchParams, useSearchParams, usePageParam } from "../lib/url";
import { adapterAbi, IS_HUB, STANDARD_NAMES } from "../lib/chain";
import { sendTx } from "../lib/tx";

const PAGE_SIZE = 25;

export function AttestationsPage() {
  const { signer, overview, navigate, refresh, toast } = useApp();
  const [busy, setBusy] = useState<string | null>(null);
  const [mineOnly, setMineOnly] = useState(false);
  const [types, setTypes] = useState<string[]>([]);
  const [standards, setStandards] = useState<string[]>([]);
  const [showFilters, setShowFilters] = useState(false);
  const [page, setPage] = usePageParam();
  const params = useSearchParams();
  const resolution = params.get("resolution") === "unresolved" ? "unresolved" : undefined;
  const from = params.has("from") ? Number(params.get("from")) : undefined;
  const to = params.has("to") ? Number(params.get("to")) : undefined;
  const chain = useChainParam(); // ?chain=base on the hub

  // The indexer filters, orders and slices; each row comes with the identity it is about.
  const attester = mineOnly && signer ? signer.address : undefined;
  const { data, status } = useLive(
    () => api.attestations({ limit: PAGE_SIZE, offset: page * PAGE_SIZE, type: types, standard: standards, attester, resolution, from, to, chain: chain ? [chain] : undefined }),
    [page, types.join(","), standards.join(","), attester, chain, resolution, from, to],
  );
  // A change of filters goes back to the first page without leaving a history entry.
  useEffect(() => {
    if (page > 0) setPage(0, "replace");
  }, [types.join(","), standards.join(","), attester]);

  const loading = !data && status === "loading";
  const shown = data?.items ?? [];
  const total = data?.total ?? 0;
  const active = types.length + standards.length + (mineOnly ? 1 : 0);

  return (
    <div className="page page-wide fade-in">
      <div className="page-head">
        <h1 className="page-title">Attestations</h1>
      </div>
      <p className="page-sub">
        {resolution ? "Feedback referring to UBIDs with no identity record yet. These references are separate from counterfactual registrations." : "Public statements about agents."}
      </p>
      <div className="row" style={{ gap: 10, flexWrap: "wrap", marginBottom: 12 }}>
        {IS_HUB && <ChainFilter />}
        <label className="row small" style={{ gap: 6 }}><input type="checkbox" checked={!!resolution} onChange={(e) => setSearchParams((p) => { if (e.target.checked) p.set("resolution", "unresolved"); else p.delete("resolution"); p.delete("page"); }, "replace")} /> Referenced-only identities</label>
        {(from !== undefined || to !== undefined) && <span className="small t3">First referenced: <EventDate timestamp={from} /> – <EventDate timestamp={to} /> <button className="agent-link" onClick={() => setSearchParams((p) => { p.delete("from"); p.delete("to"); p.delete("page"); }, "replace")}>Clear dates</button></span>}
        <button className={`btn btn-sm${active ? " is-active" : ""}`} onClick={() => setShowFilters(true)}>
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
            <path d="M3 5h18l-7 8.5V19l-4 2v-7.5z" />
          </svg>
          Filter{active > 0 && <span className="num"> · {active}</span>}
        </button>
      </div>

      <div className="card card-table table-scroll">
        <table className="table clickable">
          <thead>
            <tr>
              <th><Tip tip="The identity the statement is about. The mark beside it: a chain link means an ERC-8004 agent is minted for it, a dashed ring means it is a counterfactual claim only, a dotted ring means nothing has claimed it yet.">UBID</Tip></th>{IS_HUB && <th>Chain</th>}<th>Type</th><th>Standard</th><th>Controller</th><th>Attester</th><th>Payload</th><th className="td-right">Date / block</th><th>State</th><th></th>
            </tr>
          </thead>
          <tbody>
            {shown.map((a) => {
              const target = a.target ?? null;
              return (
                <tr key={a.attestationId} onClick={() => navigate(`/attestation/${a.attestationId}`)}>
                  <td>
                    <span className="row" style={{ gap: 6 }}>
                      <UbidCell ubid={a.ubid} image={target?.image} registration={target ? registrationOf(target) : "none"} />
                      {!target && <Badge tone="warn" tip="No claim or binding matches this UBID yet. The statement is kept and gains meaning if one arrives.">unresolved</Badge>}
                    </span>
                  </td>
                  {IS_HUB && <td><ChainTag chain={a.chain} /></td>}
                  <td><TypeBadge name={a.typeName} /></td>
                  <td>{target ? <StandardBadge id={target} /> : <span className="t3">—</span>}</td>
                  <td>{target ? <ControllerCell id={target} /> : <span className="t3">—</span>}</td>
                  <td><Addr value={a.attester} n={8} /></td>
                  <td className="mono t2" style={{ maxWidth: 220, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                    {payloadPreview(a)}
                  </td>
                  <td className="td-right num"><div><EventDate timestamp={a.order.timestamp} recent /></div><span className="t3 small">Block {a.order.blockNumber}</span></td>
                  <td>{a.revoked ? <Badge tone="danger">revoked</Badge> : <Badge tone="ok">live</Badge>}</td>
                  <td className="td-right">
                    {a.attester === signer?.address && !a.revoked && (
                      <button
                        className="btn btn-sm btn-danger"
                        disabled={busy === a.attestationId}
                        onClick={async (e) => {
                          e.stopPropagation();
                          setBusy(a.attestationId);
                          const adapter = adapterOf(overview, a.chain);
                          if (!adapter) {
                            setBusy(null);
                            return toast("Can't find this chain's adapter yet - try again in a moment");
                          }
                          const r = await sendTx(signer, a.chain, adapter, adapterAbi, "revoke", [a.attestationId]);
                          toast(r.message);
                          await settle(refresh);
                          setBusy(null);
                        }}
                      >
                        {busy === a.attestationId ? <Spinner /> : "Revoke"}
                      </button>
                    )}
                  </td>
                </tr>
              );
            })}
            {loading && <SkeletonRows widths={IS_HUB ? [0, 40, 40, 50, 60, 55, 70, 35, 30, 20] : [0, 40, 50, 60, 55, 70, 35, 30, 20]} />}
            {!data && status === "error" && (
              <tr className="is-static"><td colSpan={IS_HUB ? 10 : 9}><Empty kind="offline">Can't reach the indexer - retrying every few seconds.</Empty></td></tr>
            )}
            {data && total === 0 && (
              <tr className="is-static"><td colSpan={IS_HUB ? 10 : 9}><Empty kind={active ? "search" : "none"}>{active ? "Nothing matches these filters." : "No attestations yet."}</Empty></td></tr>
            )}
          </tbody>
        </table>
      </div>
      <div className="row" style={{ marginTop: 10, justifyContent: "flex-end" }}>
        <Pager offset={page * PAGE_SIZE} limit={PAGE_SIZE} total={total} onChange={(o) => setPage(o / PAGE_SIZE)} />
      </div>

      {showFilters && (
        <Modal title="Filter attestations" onClose={() => setShowFilters(false)}>
          <div className="field">
            <label>Type</label>
            <MultiSelect
              options={Object.keys(TYPE_HUE)}
              values={types}
              onChange={setTypes}
              placeholder="Any type"
              render={(t) => <TypeBadge name={t} />}
            />
          </div>
          <div className="field">
            <label>Standard</label>
            <MultiSelect
              options={STANDARD_NAMES}
              values={standards}
              onChange={setStandards}
              placeholder="Any standard"
              render={(n) => <StandardBadge name={n} />}
            />
            <span className="hint">A standard filter hides statements about UBIDs nothing has claimed yet.</span>
          </div>
          {signer && (
            <div className="field">
              <label className="ms-option" style={{ padding: 0, fontSize: 12.5 }}>
                <input type="checkbox" checked={mineOnly} onChange={(e) => setMineOnly(e.target.checked)} />
                Only statements made by {signer.label}
              </label>
            </div>
          )}
          <div className="row spread" style={{ marginTop: 16 }}>
            <button className="btn btn-ghost btn-sm" disabled={!active} onClick={() => { setTypes([]); setStandards([]); setMineOnly(false); }}>Clear</button>
            <button className="btn btn-primary" onClick={() => setShowFilters(false)}>Done</button>
          </div>
        </Modal>
      )}
    </div>
  );
}

/** What a statement's payload says, by its type's encoding: a star value, a score with optional
 *  text, text alone, a score with a transaction hash and text, or nothing (account confirmation). */
export interface Payload {
  star?: boolean;
  score?: number | null;
  text?: string;
  /** The transaction the statement is about - INTERACTION carries it in the payload; other types may carry it in the variant slot. */
  reference?: Hex | null;
  /** The score is a single byte, 0-100; anything else is an invalid payload at read time. */
  valid: boolean;
}

export function decodePayload(a: AttestationRow): Payload {
  const raw = a.data.slice(2);
  const byte = raw.length >= 2 ? parseInt(raw.slice(0, 2), 16) : NaN;
  const ref = a.variant && a.variant !== ZERO32 ? a.variant : null;
  switch (a.typeName) {
    case "STAR":
      return { star: byte === 1, valid: raw.length === 2 && (byte === 0 || byte === 1) };
    case "RATING":
      return { score: Number.isNaN(byte) ? null : byte, text: raw.length > 2 ? utf8("0x" + raw.slice(2)) : "", reference: ref, valid: !Number.isNaN(byte) && byte <= 100 };
    case "REVIEW":
      return { text: utf8(a.data), reference: ref, valid: raw.length > 0 };
    case "INTERACTION":
      return { score: Number.isNaN(byte) ? null : byte, reference: raw.length >= 66 ? (`0x${raw.slice(2, 66)}` as Hex) : ref, text: raw.length > 66 ? utf8("0x" + raw.slice(66)) : "", valid: !Number.isNaN(byte) && byte <= 100 && raw.length >= 66 };
    case "CONFIRM_ACCOUNT":
      return { valid: raw.length === 0 };
    default:
      return { valid: false };
  }
}

const ZERO32 = `0x${"00".repeat(32)}`;

export function payloadPreview(a: AttestationRow): string {
  const p = decodePayload(a);
  if (a.typeName === "STAR") return p.star ? "★ 1" : "0";
  if (a.typeName === "RATING") return `${p.score ?? "?"}/100${p.text ? ` ${p.text}` : ""}`;
  if (a.typeName === "CONFIRM_ACCOUNT") return "—";
  if (a.typeName === "REVIEW") return p.text ?? "";
  if (a.typeName === "INTERACTION") return `${p.score ?? "?"}/100 ${p.text ?? ""}`;
  return a.data;
}

function utf8(hex: string): string {
  const bytes = hex.slice(2).match(/.{2}/g) ?? [];
  try {
    return new TextDecoder().decode(new Uint8Array(bytes.map((b) => parseInt(b, 16))));
  } catch {
    return hex;
  }
}
