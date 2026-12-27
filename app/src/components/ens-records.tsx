import { useEffect, useState } from "react";
import type { Abi, Address } from "viem";
import { Badge, Empty, Spinner } from "./ui";
import { useApp, settle } from "../lib/app-state";
import { revertReason, sendTx } from "../lib/tx";
import { api } from "../lib/api";
import {
  ENS_CHAIN, ENS_RECORD_FIELDS, ensAppUrl, ensip25Key, ensRecordsCall, ensResolverOf, readEnsRecords, validEnsDisplay,
  type EnsNameRef, type EnsRecordValues,
} from "../lib/ens";

/**
 * An ENS-bound agent's details, written where they live: the name's own text records. One form,
 * one transaction for whatever changed. With an agent id it also sets the record by which the
 * name confirms the agent as its own (ENSIP-25), if that isn't set yet.
 *
 * Shown only on someone's say-so - after a registration, or behind a button on a profile - since
 * it reads the name's records from the chain as it opens.
 */
export function EnsRecords({ name, version, registry, agentId, onSaved }: EnsNameRef & { agentId: string | null; onSaved?: () => void }) {
  const { signer, refresh, toast } = useApp();
  const ref: EnsNameRef = { name, version, registry };
  const [loaded, setLoaded] = useState<{ resolver: Address | null; values: EnsRecordValues; verified: boolean } | null>(null);
  const [failed, setFailed] = useState(false);
  const [form, setForm] = useState<EnsRecordValues | null>(null);
  const [busy, setBusy] = useState(false);
  const [round, setRound] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setFailed(false);
    Promise.all([ensResolverOf(ref), readEnsRecords(name, agentId)])
      .then(([resolver, r]) => {
        if (cancelled) return;
        setLoaded({ resolver, ...r });
        setForm(r.values);
      })
      .catch(() => !cancelled && setFailed(true));
    return () => {
      cancelled = true;
    };
  }, [name, version, registry, agentId, round]);

  if (failed) return <Empty kind="offline">Couldn't read {name}'s records just now.</Empty>;
  if (!loaded || !form) return <p className="hint" style={{ margin: 0 }}><Spinner /> reading {name}'s records…</p>;
  if (!loaded.resolver) {
    return (
      <p className="callout callout-warn" style={{ margin: 0 }}>
        <b>{name} has no resolver.</b> Records are kept in a resolver, and this name doesn't have one set. Set one in{" "}
        <a className="agent-link" href={ensAppUrl(name)} target="_blank" rel="noopener noreferrer">the ENS app</a>, then come back.
      </p>
    );
  }

  const changed: [string, string][] = ENS_RECORD_FIELDS.filter((f) => form[f.id].trim() !== loaded.values[f.id]).map((f) => [f.key, form[f.id].trim()]);
  const confirm = !!agentId && !loaded.verified;
  const records: [string, string][] = confirm ? [...changed, [ensip25Key(agentId!), "1"]] : changed;
  const displayOk = validEnsDisplay(form.display.trim(), name);

  const save = async () => {
    setBusy(true);
    const call = ensRecordsCall(ref, records);
    const r = await sendTx(signer, ENS_CHAIN, loaded.resolver!, call.abi as Abi, call.functionName, call.args);
    if (r.ok) {
      toast("Records saved");
      api.ensChanged(name);
      setRound((n) => n + 1);
      await settle(refresh);
      onSaved?.();
    } else {
      toast(/^Not allowed|revert/i.test(r.message) ? `The name's resolver didn't accept that from this wallet. ${revertReason(r.message)}` : r.message);
    }
    setBusy(false);
  };

  return (
    <>
      {ENS_RECORD_FIELDS.map((f) => (
        <div className="field" key={f.id}>
          <label>{f.label}</label>
          {f.long
            ? <textarea className="textarea" rows={3} value={form[f.id]} onChange={(e) => setForm({ ...form, [f.id]: e.target.value })} />
            : <input className="input" placeholder={f.id === "display" ? name : undefined} value={form[f.id]} onChange={(e) => setForm({ ...form, [f.id]: e.target.value })} />}
          {f.id === "display" && !displayOk
            ? <span className="hint" style={{ color: "var(--danger)" }}>That's a different name. Only the capitals can change.</span>
            : <span className="hint">{f.hint}</span>}
        </div>
      ))}
      {agentId && (
        <p className="t2 small" style={{ margin: "14px 0 0" }}>
          <span className="row wrap" style={{ gap: 8 }}>
            {loaded.verified ? <Badge tone="ok">confirmed by the name</Badge> : <Badge tone="outline">not confirmed yet</Badge>}
            <span>{loaded.verified ? `${name} says agent ${agentId} is its own.` : `Saving also sets the record where ${name} says agent ${agentId} is its own.`}</span>
          </span>
        </p>
      )}
      <div className="row" style={{ marginTop: 14 }}>
        <button className="btn btn-primary" disabled={busy || !signer || records.length === 0 || !displayOk} onClick={save}>
          {busy ? <Spinner /> : records.length > 1 ? `Save ${records.length} records` : "Save"}
        </button>
        <span className="hint">{!signer ? "Connect the wallet that owns the name." : records.length === 0 ? "Nothing to save." : "One transaction, to the name's resolver."}</span>
      </div>
    </>
  );
}
