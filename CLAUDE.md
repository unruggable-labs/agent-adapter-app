# agent-adapter-app

**The product in one sentence: profiles and reviews for AI agents** — the wallets agents do
business with get a lookup ("who operates this, and are they any good?"). Lead every surface
and explanation with that; introduce mechanism only as answers to attacks (impersonation →
mutual pointing, review-wiping → append-only log, cost → counterfactual claims, ownership →
deed bindings). Vocabulary, as the docs use it: **the agent** (off-chain
software) / **the profile** (what people look up, named by its UBID, where reputation lives) /
**the controller** (the token, contract or address the profile is bound to; the **holder** is
whoever has it now) / **the operating wallet** (the key the agent signs with).
Say "agent", never "bot". Copy is written in Thomas's plain voice: short sentences,
contractions, no jargon-first explanations, plain dashes (never em dashes) in all site copy,
tooltips kept to the fewest sentences that do the job.

## Map

- `indexer/` — event-sourced projection engine over the Adapter contracts (the adapter is
  emit-only; the indexer IS the database — state is a fold over chain events). **Two processes
  an instance since Dec 2026:** the indexer (`serve.ts <hub|network>`) folds the chain, runs the
  worker and writes the chain's SQLite file; the API (`serve.ts api <hub|network>`, `reader.ts`)
  answers every request from that file and holds nothing but a cache that empties when the file
  changes (`statements.ts`). A restart of the indexer is not an outage; the API restarts in a
  couple of seconds. `ADAPTER_SPLIT=1` is what makes it two; without it (the demo, local dev)
  one process does both, from memory. The same query code runs either way: `queries.ts`,
  `service.ts` and `server.ts` are written against `StoreView` (`projection.ts`: the fold's
  memory, or `sqlstore.ts`: its rows), `ViewReader` (`views.ts`) and `AdvisoryRead`/`TokenRead`.
  `readmodel.ts` is the tables lists are asked of (identities, statements, with the columns
  lists filter and sort by, and each row's state as the fold holds it): written when an event
  touches a UBID, stamped with the log they were built from, checked 500 rows a minute against
  the store. Tests ask every list, search and the whole API both ways (memory and file) and
  require the same answers (`test/readmodel.test.ts`) - keep that true when a query changes.
  Only the fold's own state (identities, statements, history) is in the indexer's memory;
  cards, holders and token lists are read from their rows. `npm run bench` (`scripts/bench.ts`)
  measures start and requests at a size; run it before and after changing how state is kept.
  The API process keeps each answer until a chain's file changes
  (five seconds at most; stats until the log changes) and `API_WORKERS` makes it several processes on
  the one port; `npm run loadtest` measures what it answers a second (deploy/README.md, "Many
  requests at once"). The stats are worked out on a second thread in each API process
  (`stats-aside.ts`, `stats-thread.ts`, started through `stats-thread-boot.mjs`), so a count over a
  whole event log holds up no other answer; the process answers them itself if the thread isn't up. `/api/health` (`health.ts`, bearer `HEALTH_TOKEN`) is the outside monitor's: pass, warn or
  fail per check; `/api/ready` is the open yes or no a deploy waits on. The event log is
  kept in SQLite (`eventlog.ts`, `data/<network>.sqlite`, `node:sqlite`, no native deps): a
  restart folds from the file and syncs from its checkpoint; a reorg truncates the log at the
  fork point and refolds (`ingest.ts`). The file is a copy of the chain - delete it to re-index.
  `SPEC.md` documents the projection rules. `serve.ts` = the indexer entrypoint, one chain or
  several in one process (`serve.ts hub` = the mainnets, adapterscan.com); `runtime.ts` = one chain
  running (poller, worker, watcher, status), failing on its own; `queries.ts`/`service.ts` answer
  for a list of chains, rows tagged with their chain, lists merged by block time (collections are
  token contracts grouped from the identities, per chain: `/collections`, `/collection/<chain>/<addr>`);
  `run-demo.ts` = anvil devnet + seeded scenario + assertions; `service.ts` = host-agnostic
  API core (a request for a chain's own hostname sees that chain alone); `views.ts` = identity views, with a worker that reads the chain facts around each
  identity (holder, name, trust base, card, cited transactions) and keeps them in the SQLite file
  (`advisories.ts`); `watch.ts` follows the bound contracts' transfer/upgrade/metadata events to
  say what to re-read; `tokens.ts` lists every token of the ERC-721
  collections records are bound to (ids and holders read from the contract, kept current by the watcher's
  transfers; names and pictures read once a page shows them), so a collection's page can show the
  unbound tokens with a Bind link (`/collection/<chain>/<addr>?show=all`, `/api/collection/<addr>/tokens`;
  `/create?chain=&address=&tokenId=&standard=` opens the wizard filled in); `ens.ts` is ENS names as controllers, on Ethereum only (it took over ens8004.xyz): a worker reads
  which name each bound ENS token is, whether anyone still controls it (`state`: ok, stranded by an
  ENSv2 migration, wrapped, reminted, expired) and the name's manifest from its text records, one
  batched call a name, into `ens_names`; `/api/manifest/<tokenContract>/<tokenId>` (what those
  agents' URIs point at, ens8004.xyz's paths included, for good), `/api/ens/<name>` and
  `/agents/<name>` answer from it, an identity's view carries `ens`, and `/api/ens` lists every agent
  bound to a name (the app's `/ens` page: the way into the wizard, your names, that list). `ens-names.ts` is the one
  thing here asked of the outside by a request: `/api/ens-names/<address>`, a wallet's .eth names from
  enswhois with our key, for the wizard's list. The app's side is
  `app/src/lib/ens.ts`: the wizard's "An ENS name" (`/create?ens=<name>`) works out the token and
  standard, and the name's records are written from the app (v1 and v2 resolvers take writes differently); `pictures.ts` keeps our own small WebP copy of every picture the worker
  reads (`data/pictures`, served at `/pic/<key>.webp`; the API hands out that path once it exists). No request and no page view reads the chain; `stats.ts` = usage over the event log's fact columns and block timestamps (counted from the facts held in memory; the SQL beside them says what each count means and the tests hold the two equal) for
  `/api/stats/*` and the `/stats` page (stats.adapterscan.com shows every chain combined, the page
  fanning out to each chain's API). `ratelimit.ts` = the public API's
  per-caller fair-use limit (the box and ADAPTER_API_KEY exempt). `server.ts` also serves the built
  app's HTML for page paths with title/description/social-card tags filled in (`meta.ts`), the
  card PNGs at `/og/*` (`og.ts`, satori + resvg), `robots.txt` and `sitemap.xml` - Caddy sends
  non-file paths to it. The app uses path routes (`/identity/<ubid>`), not hash routes.
- `app/` — Vite/React UI (Linear/Stripe-register design, tokens in `src/design.css`, light
  default + dark toggle). Two entries in one build: `index.html` (the explorer) and `docs.html`
  (`src/docs/`, the documentation site at docs.adapterscan.com - the model page, the protocol
  concepts, a quickstart, the contract map and deployments; the contract repo stays the source
  of truth and the docs link to it). Docs pages are paths (`src/docs/route.ts`; under /docs/ in dev),
  and `npm run build` also renders each one to plain HTML and Markdown with llms.txt and
  llms-full.txt (`scripts/prerender-docs.mjs`, from the same components) - a fetch with no
  JavaScript gets the words. The explorer's pages get the same from the indexer: a short plain
  summary in the body (`indexer/src/plain.ts`, hidden by CSS once the app boots) and /llms.txt
  describing the JSON API. Dev-only: local-devnet network + anvil persona writes, chosen with
  VITE_NETWORK=local; VITE_NETWORK=hub is the multichain explorer against a local hub (:8792). Production picks Sepolia or Ethereum from the hostname; writes go through the user's
  connected wallet (wagmi + Reown AppKit, needs VITE_WC_PROJECT_ID). Personas are devnet-only.
- `contracts/` + `indexer/artifacts/` — vendored demo mock + build artifacts; regeneration
  from the contracts repo is documented in `indexer/src/abi.ts`.
- Contracts live in `unruggable-labs/adapter` (Prem's repo — audit-grade, don't put product
  code there). Sepolia proxy `0x7621630cB63a73a194f45A3E6801B8C6A7eC2f92`, v0.0.17 cutover
  block 11661779. Ethereum proxy `0xde152AfB7db5373F34876E1499fbD893A82dD336`, v0.0.17 from block
  26285388.

## Commands

- `npm run dev:all` (repo root) — full local stack: :8787 local API, :8788 Sepolia API, :5173 app
- `cd indexer && npm test` — projection conformance tests
- `cd indexer && npx tsx src/run-demo.ts` — full e2e with assertions (must stay green)

## Deploy

A deploy is started by hand: run the Deploy workflow on `main` (a push only runs the checks).
It goes GitHub Action → Hetzner box (a CX33: 4 vCPU, 8 GB; it was ens8004.xyz's, an app retired
into this one on 27 Dec 2026 - the hub still serves its manifest URLs, see deploy/README.md) →
systemd `adapter-indexer@<instance>` (on its port + 100) and `adapter-api@<instance>` (the
public port) + Caddy. The deploy builds the app beside the live one and swaps it in, restarts
each indexer (the API serving meanwhile) and then its API, and each must answer `/api/ready`
with 200; `Deploy` takes a `sha` to roll back to. One static build; the app picks its site from
the hostname (`lib/chain.ts`): adapterscan.com is the multichain explorer (rows carry their
`chain`, links and writes use the record's chain), testnet.adapterscan.com is Sepolia alone. Instances: `@sepolia` (8788) and `@hub` (8792, the mainnets in one process, serving
the apex and each chain's own hostname) - the per-chain `@robinhood`/`@base` units are retired by
the cutover in deploy/README.md. A chain's file has one writer (the lock is on `<chain>.sqlite.writer`) and any number of readers. Live: testnet.adapterscan.com (Sepolia),
robinhood.adapterscan.com (Robinhood Chain, proxy 0x000000009d62675362a58911e3f32FEcf46F5E18,
v0.0.17 from block 75810067), base.adapterscan.com (Base, proxy 0x270d25D2c59A8bcA1B0f40ad95fF7806c0025c27,
v0.0.17 from block 52991843), Ethereum (proxy 0xde152AfB7db5373F34876E1499fbD893A82dD336, v0.0.17
from block 26285388) - all three at adapterscan.com. Server config is versioned in `deploy/`; box access:
`ssh ens8004` (deploy) or `root@178.105.235.22` (same key, admin). RPC is PublicNode's free
endpoint by default (`SEPOLIA_RPC_URL` in `/etc/adapter.env` overrides; beware: load-balanced
free RPCs have been observed returning incomplete logs — serve.ts verifies backfills).

## Health checks

When a change adds, removes or alters a database, external service, public API route, MCP tool,
background job or scheduled task, update the checks in the health endpoint in the same change,
and update the "Health checks" section of the README (`deploy/README.md`).

How that works here: a chain's background work is named in `JOBS` (`indexer/src/runtime.ts`)
and every timer is set through `ChainRuntime.every`, which takes a name from it; the health
endpoint (`indexer/src/health.ts`) makes a check of each job. A new loop gets a line in `JOBS`
(how late is late, whether the site is broken without it) and a call to `ok(name)` where it
succeeds. A timer set anywhere else fails `test/health.test.ts` until it has a check.

## Empty states

Anything with nothing to show - a list, a table, a card, a chart, a search with no match, a page
that couldn't load - uses `<Empty>` (`app/src/components/ui.tsx`): a medium icon above one line,
centred in the space the content would take. Never a bare line of text. Pick the `kind` that says
why it is empty: `none` (nothing yet), `search` (a search or filter matched nothing), `offline`
(couldn't be loaded), `wallet` (needs a wallet connected). A new reason gets a new icon there,
not a one-off in a page.

## Open decisions

The product is Adapterscan at adapterscan.com; the repo name is still the old placeholder. The trust-flag
policy is disclosure-not-suppression by explicit decision (see indexer/SPEC.md §6).
