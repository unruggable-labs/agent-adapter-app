import { DatabaseSync } from "node:sqlite";
import { METRICS, series } from "./src/stats.js";
const db = new DatabaseSync(process.argv[2]);
if (process.argv[3]) { db.exec(process.argv[3]); db.exec("ANALYZE"); }
const now = Math.floor(Date.now() / 1000);
const w = { from: now - 300 * 86400, to: now };
const time = (f: () => unknown) => { const t = performance.now(); f(); return performance.now() - t; };
let total = 0; const parts: string[] = [];
for (const m of METRICS) { const ms = Math.min(time(() => series(db, m, "week", w)), time(() => series(db, m, "week", w))); total += ms; parts.push(`${m} ${ms.toFixed(0)}`); }
console.log("series:", parts.join(", "), "| total", total.toFixed(0));
const CREATING = "'CounterfactualAgentRegistered','CounterfactualAgentURISet','CounterfactualMetadataSet','CounterfactualMetadataBatchSet','CounterfactualAgentWalletSet','CounterfactualAgentWalletUnset','AgentBound','AgentURISet','MetadataSet','AgentWalletSet','AgentWalletUnset'";
const BOUND_OF = "(SELECT ubid, MIN(bound_address) AS bound_address FROM events WHERE ubid IS NOT NULL AND bound_address IS NOT NULL GROUP BY ubid)";
const pq: Record<string, string> = {
  counts: `SELECT e.bound_address AS address, COUNT(DISTINCT e.ubid) AS identities, MIN(b.timestamp) AS first_seen, MAX(b.timestamp) AS last_event FROM events e JOIN blocks b ON b.number = e.block_number WHERE e.bound_address IS NOT NULL AND e.event_name IN (${CREATING}) GROUP BY e.bound_address`,
  registered: "SELECT bound_address AS address, COUNT(DISTINCT ubid) AS n FROM events WHERE event_name = 'AgentBound' AND bound_address IS NOT NULL GROUP BY bound_address",
  statements: `SELECT p.bound_address AS address, COUNT(*) AS n, COUNT(DISTINCT e.actor) AS attesters FROM events e JOIN ${BOUND_OF} p ON p.ubid = e.ubid WHERE e.event_name = 'Attested' GROUP BY p.bound_address`,
  lastAny: `SELECT COALESCE(e.bound_address, p.bound_address) AS address, MAX(b.timestamp) AS last FROM events e LEFT JOIN ${BOUND_OF} p ON p.ubid = e.ubid JOIN blocks b ON b.number = e.block_number WHERE COALESCE(e.bound_address, p.bound_address) IS NOT NULL GROUP BY address`,
  span: "SELECT MIN(b.timestamp) AS first, MAX(b.timestamp) AS last FROM events e JOIN blocks b ON b.number = e.block_number",
  unstamped: "SELECT COUNT(DISTINCT e.block_number) AS n FROM events e JOIN blocks b ON b.number = e.block_number WHERE b.timestamp IS NULL",
};
console.log("projects+overview sql:", Object.entries(pq).map(([k, q]) => `${k} ${Math.min(time(() => db.prepare(q).all()), time(() => db.prepare(q).all())).toFixed(0)}`).join(", "));
