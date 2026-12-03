# Adapter8004 v0.0.17 — Indexer Projection Rules

**Status:** working draft, written alongside the reference indexer in this package. The contract
prescribes only what its interface comments state; everything else here is this indexer's projection
policy, recorded so a second implementation can conform. Rules marked **(contract)** restate the
adapter's own documentation; rules marked **(policy)** are choices this indexer makes and surfaces —
they never suppress data.

The adapter is emit-only for everything except `Binding` storage, so **the indexer is the database,
not a cache**: two conforming indexers fed the same logs must agree on every projected state.

## 1. Identity model

- **(contract)** The identity of a claim is its UBID:
  `keccak256(abi.encode(adapterInteroperableAddress, standard, boundAddress, tokenId))`, with
  `standard` as the `IERC8217.Standard` uint8 and the adapter bytes as the ERC-7930 v1
  Interoperable Address. Consumers key on the UBID, never on `(boundAddress, tokenId)`.
- **(contract)** The UBID is chain- and adapter-scoped by the ERC-7930 bytes. Never merge identities
  across chains or adapter deployments.
- **(contract)** A registered agent's `bindingHashOf(agentId)` derives the same UBID, so an
  `AgentBound` whose stored binding shares the coordinates **joins** the counterfactual history —
  one identity row, both statuses. No link assertion exists; the join is by construction.
- **J-2 (product).** A token can be registered more than once; each `AgentBound` joins the same
  UBID. The newest registration in log order is the live agent: the profile, the card (its
  registration file), the social card and the plain summary name that one only. The earlier agent
  ids are **superseded** - kept in `agentIds` (log order, live one last), shown in the history, and
  still found by search, but not presented as a second identity. Keeping two live ERC-8004
  identities for one token is complexity nobody needs (decision of 16 Nov 2026).
- **(contract)** `Standard` and `AttestationType` numbering is identity-critical and append-only.
- **H-1 (deployment).** Where an adapter ran an earlier implementation before v0.0.17 (Ethereum,
  Base), the log starts at the proxy's deployment, not the upgrade. Those implementations
  registered agents with the same `AgentBound` / `AgentURISet` / `AgentWalletSet` / `MetadataSet`
  events and the same stored binding hash (checked against `bindingHashOf` for the last day of
  Ethereum's and a sample of Base's), so their agents are live and keep their UBIDs. Their
  counterfactual claims used an older UBID formula: Base has one (block 48675160, a test claim
  for `https://example.com/agent.json`), and I-1 drops it, as it should - its hash names no
  binding under v0.0.17. Its events carry no
  UBID - neither does v0.0.17's `AgentBound` - and the UBID is derived from the coordinates as
  for any `AgentBound`. The upgrade block is kept in the log's meta (`upgradeBlock`); history
  entries before it carry `legacy: true` and identities created before it `legacy: true`.
  Sepolia's earlier implementation used another event scheme: its log starts at the upgrade.

## 2. Ordering and integrity

- **O-1 (contract).** Total order by `(blockNumber, logIndex)`. Nothing else — not tx position,
  not timestamps.
- **O-2 (policy).** Reorg handling is replay: discard the store and re-apply the canonical log.
  In the running indexer the canonical log is the SQLite event log truncated at the fork point
  (the newest stored block whose hash the chain still has); the store is reset and folded again
  from it. The stored log is a copy of the chain, never a source.
  Equivalent-to-fresh-replay is the conformance requirement.
- **I-1 (contract).** Every counterfactual event and `WalletUBIDSet` carries its full coordinates,
  so a single log line is self-verifying. Recompute the UBID from the event's own
  `(standard, boundAddress, tokenId)` fields; **drop** (and count) any event whose recomputation
  does not match its hash topic. Same for `Attested`: recompute the `attestationId` from the event
  fields plus its block number and drop mismatches.

## 3. Counterfactual fold (per UBID, in O-1 order)

- **R-1 (contract).** `CounterfactualAgentRegistered` is a full re-statement: sets `claimed`,
  replaces `agentURI`, and **replaces** the metadata map with exactly the carried entries.
- **R-2 (contract).** `URISet` replaces the URI; `MetadataSet` and each batch entry upsert one
  key; `WalletSet`/`WalletUnset` act on the wallet field alone (field-level — there is no
  whole-claim tombstone).
- **R-3 (contract).** Latest event wins, per UBID, per field. There is **no authority
  subordination** in v0.0.17: collection-authored and owner-authored events rank equally.
- **R-4 (policy).** Field events that precede any registration are retained and surfaced with
  `claimed: false`, never hidden. Hiding data the chain contains is how two indexers diverge.
- **R-5 (policy — trust flags, token standards only).** An event is *collection-authored* iff
  `emitter == boundAddress`. The indexer tracks, per identity:
  - `collectionAuthoredAfterOwner` — a collection-authored event was applied after an
    owner-authored event existed. This is the burn-reopen signature: the pre-mint window is the
    only legitimate collection-authority period, so collection speech after an owner has spoken
    is either post-burn or spoofing. Flagged, not suppressed (R-3 is normative).
  - `lastEventCollectionAuthored` — whether the current claim is the collection's.
  - At read time, whether the bound token is *currently* ownerless (`ownerOf` reverting or zero).
  Consumers decide what the flags mean; this indexer's UI treats
  `collectionAuthoredAfterOwner` as "reputation may describe a previous claimant's agent."

## 4. Wallet UBID (reverse resolution)

- **(contract)** Latest `WalletUBIDSet` per account wins; `WalletUBIDCleared` unsets. Since the
  audit round, both are strictly `msg.sender`-only (the acting-for surface was removed), so the
  event's account and actor fields always match; smart-wallet authorization is the wallet's own
  concern. Event ABIs and topics are unchanged, so the projection is unaffected.
- **(contract)** A designation is a self-assertion. It is **verified** only under mutual
  pointing: the designated identity's current `agentWallet` names the account back. The indexer
  exposes both directions and never presents a one-directional claim as verified.

## 5. Attestations (restating `docs/specs/attestation-type-registry-v1.md` §5–§7)

- Collapse: byte-identical content (same attester, ubid, type, variant, data, block) is one
  statement with one id. "Block" is `block.number` as the contract saw it: on Arbitrum-style
  chains (Robinhood Chain) that is the parent chain's block, exposed by the node as the L2
  block's `l1BlockNumber`, not the log's own block. The ingester reads it per block; the
  projection recomputes ids with it. Ordering still uses the log's own (blockNumber, logIndex). Re-emitting a revoked id reactivates it in log order.
- `AttestationRevoked` changes state only when `revoker == attester` of the named statement;
  everything else — unknown id, zero id, wrong revoker — is recorded inert history.
- State classes (`CONFIRM_ACCOUNT`, `STAR`, `RATING`): latest live statement per
  `(attester, ubid, type)`; revocation can resurrect an older live statement.
- Stream classes (`REVIEW`, `INTERACTION`): all live statements accumulate.
- Payload validity is read-time: `STAR` ∈ {0,1} (1 byte), `RATING` = `uint8 score ≤ 100` optionally
  followed by UTF-8 review text (so a 1-byte rating and a rating-with-review are one type),
  `INTERACTION` ≥ 33 bytes (`uint8 score ≤ 100 || bytes32 reference || text`). `REVIEW` (UTF-8,
  non-empty) is a comment: text with no score, shown with the reviews, in no average. Invalid
  payloads are excluded from aggregation, never errors.
- Two levels of feedback, by type: `RATING` is the attester's opinion of the agent as a whole -
  one live statement per attester, latest wins, its text is that attester's review and
  re-rating supersedes both. `INTERACTION` is a record of one dealing, keyed by its reference;
  many per attester. Their scores are averaged separately and never blended.
- Aggregation: `STAR` counts attesters whose live value is 1; `RATING` averages per-attester
  live values.
- `CONFIRM_ACCOUNT` counts only while the identity's **current** forward `account[...]` metadata
  names the attester (live, indexer-mediated check).
- A target UBID matching no identity is **unresolved**, retained, and acquires meaning if a claim
  arrives later. Attest-before-claim is a supported flow, not an anomaly.

## 6. Trust-base disclosure (policy)

Why the burn-reopen pattern is a **flag plus a static probe**, not a demotion rule:

Binding an agent to a token adopts the collection's rules as part of the identity's security
model. The adapter already accepts this shape elsewhere and refuses to second-guess it — an
`ACCOUNT` address can install a 7702 delegation and permanently widen its authority; a
`CONTRACT_OWNABLE` contract can renounce ownership and freeze its identity. A post-burn
collection re-claim is the same shape: an action outside the adapter, taken under rules that
were readable before anyone bound. Demoting collection-authored events after first owner speech
(the earlier D3 design) would also break legitimate burn-and-reissue flows — collections whose
stated rule is that identity follows the reissued token. So latest-wins stays normative and the
indexer's job is **disclosure**, in two tenses:

- **After the fact** — the event-derived flags of §3 R-5 (`collectionAuthoredAfterOwner`,
  `lastEventCollectionAuthored`, read-time ownerless probe).
- **Before the fact** — a static probe of the bound contract (`src/trustbase.ts`). A re-claim
  needs two capabilities at once: (a) tokens can become ownerless (burn), and (b) the contract
  can be made to call the adapter (an outbound-call surface). Both are properties of the code.
  Upgradeability voids any static reading and is its own signal. The rollup verdicts:

  | Verdict | Meaning |
  |---|---|
  | `ruggable` | burnable AND (call surface OR upgradeable) — re-claim possible by code |
  | `unstable` | upgradeable — can acquire both capabilities after identities are bound |
  | `burnable` | tokens can die; no visible way for the collection to speak |
  | `solid` | none detected |
  | `eoa` | no code; for `ACCOUNT` subjects, a 7702 delegation is reported separately |

  Selector presence is a labeled heuristic (false negatives on non-standard dispatch, rare
  false positives on data bytes); the EIP-1967 proxy-slot checks are exact. Third parties who
  rely on an identity's reputation see the same badges, which is what makes assumption-of-risk
  fair: reliance is always "this identity, given its trust base."

## 7. Remaining question for the contract author

`emitter` is the last non-indexed field on counterfactual events. If any consumer ever needs a
filtered backfill by author class (e.g. auditing collection-authored claims at scale), indexing
it would avoid decoding every event body. Cheap now, a topic0 cutover later.

## 8. Dates, registration discovery and usage statistics (policy)

- API order objects include `timestamp` in Unix seconds when the corresponding block is dated,
  otherwise `null`. This is enrichment, never an ordering key within a chain. The app displays
  block dates in UTC and says “Date pending” rather than estimating unknown timestamps. Historical
  timestamp backfills retry every five minutes after the first sync; they are not boot-only work.
- `claims` in the stats API remains the backward-compatible metric name for **explicit
  counterfactual registrations**: the first valid `CounterfactualAgentRegistered` per UBID.
  It includes identities subsequently minted as ERC-8004 agents. Stars and other attestations
  never count as registrations. `registration=claimed` lists these identities, including promoted
  ones; optional `from`/`to` filter by the first explicit counterfactual registration's block time.
- Counterfactual fact columns are validated against the same UBID derivation as the projection.
  Old invalid facts are repaired on startup without deleting their original events. Rejected
  legacy claims therefore remain auditable but do not create phantom registrations in stats.
- `references` counts distinct currently unresolved UBIDs by the date of their first attestation.
  Feedback references do not create identity rows. `attestations?resolution=unresolved` exposes
  those statements; with `from`/`to`, the filter uses each unresolved target's first attestation.
  This category describes the current resolution state and can shrink when identities are created.
- Usage windows include the current partial hour and refresh 30 seconds after a completed load.
  An app-wide poll cannot cancel an in-flight stats load. Stats
  overview responses include `generatedAt` (Unix seconds) and `indexed` (the source chain status,
  including its last successful sync). Timestamp backlogs and unavailable/stalled sources are
  disclosed instead of implying a complete, current count.
