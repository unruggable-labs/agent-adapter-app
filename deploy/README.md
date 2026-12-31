# Box setup — adapter stack

Configuration for running the adapter indexer + app on the ens8004 Hetzner box
(178.105.235.22), versioned here so server config drift is visible in git.
Mirrors the conventions of the ens8004 repo's `deploy/` directory.

What runs where:

- `/srv/adapter` — this repo, `main` branch
- Each instance is two processes (see "Two processes" below; `ADAPTER_SPLIT=1` in
  `/etc/adapter.env`): `adapter-indexer@<name>` indexes and writes the chains' files, on its
  port + 100; `adapter-api@<name>` answers requests from them, on the public port.
- `adapter-indexer@sepolia` + `adapter-api@sepolia` — Sepolia (API on 8788, indexer on 8888, localhost)
- `adapter-indexer@hub` + `adapter-api@hub` — the mainnets (API on 8792, indexer on 8892):
  Robinhood Chain, Base and Ethereum (`HUB_NETWORKS=` in `/etc/adapter.env` overrides the list).
  It serves adapterscan.com with every chain, and each chain's own hostname
  (`robinhood.adapterscan.com`, `base.adapterscan.com`) with that chain alone. A chain whose
  RPC fails stalls on its own and shows as `stalled` in `/api/overview`; the others carry on.
  RPCs: `ROBINHOOD_RPC_URL=` (the public one is rate-limited), `BASE_RPC_URL=` and
  `MAINNET_RPC_URL=` (PublicNode by default).
- `adapter-indexer@robinhood`, `@base`, `@mainnet` (ports 8791, 8790, 8789) — the mainnets'
  own indexers from before the hub. Retired by the cutover below; a chain runs in one process
  only (its event log is locked by whoever has it open).
- Caddy — one static `app/dist` behind every hostname. `testnet.adapterscan.com` (plus the
  older `adapter.ens8004.xyz` and `adapter.178-105-235-22.sslip.io`) routes `/api/*` to the
  Sepolia indexer; the apex and `stats.` go to the hub; `robinhood.` and `base.` redirect to
  the apex.
- The indexer's state is a fold over chain events. The event log is kept in
  `/srv/adapter/indexer/data/<network>.sqlite` (ignored by git, so it survives the
  deploy's `git reset --hard`; `ADAPTER_DATA_DIR=` in `/etc/adapter.env` moves it).
  A restart folds from the file and syncs from its checkpoint; a reorg truncates the
  log at the fork point and refolds. The file is only a copy of the chain: delete it
  to re-index from the cutover block. Next to it, `data/cache` (ipfs/ar documents) and
  `data/pictures` (our small copy of every picture shown, about 50 KB each - a GB or two at
  the mainnets' size) are only caches: deleting them costs a re-fetch, nothing else.
  `/etc/adapter.env` is optional
  (`SEPOLIA_RPC_URL=` to use a dedicated RPC).
- The API is public and rate-limited per caller (`indexer/src/ratelimit.ts`: 300 requests a
  minute, bursts of 60; social cards and CSV 20; pictures 1,200). Requests from the box itself
  aren't limited, and neither are ones sending `X-Adapterscan-Key: <ADAPTER_API_KEY>` - set
  `ADAPTER_API_KEY=` in `/etc/adapter.env` for our own tools. Never put it in the app.
- `stats.adapterscan.com` is the usage page across every chain: an A record to the box, the
  Caddy block in `Caddyfile.adapter` (applied by `setup.sh`), nothing else - the page asks each
  chain's API itself.
- Wallet connection is Reown AppKit (the WalletConnect modal). It needs a project id
  from https://cloud.reown.com, free. Put it in `/srv/adapter/app/.env.production.local`
  as `VITE_WC_PROJECT_ID=…` once; the deploy copies it into the folder it builds in
  (`app.build`), where Vite reads it, and leaves the original alone (it is git-ignored). Without it the app falls
  back to plain injected-wallet buttons.

## First boot (once, needs sudo)

```bash
ssh deploy@178.105.235.22
curl -fsSL https://raw.githubusercontent.com/unruggable-labs/agent-adapter-app/main/deploy/setup.sh | bash
```

## DNS

A records → 178.105.235.22 for `adapterscan.com`, `www.adapterscan.com`,
`testnet.adapterscan.com`, `robinhood.adapterscan.com`, `base.adapterscan.com` and
`docs.adapterscan.com` (the documentation site, same build, entered through `docs.html`; the
build also writes each page as plain HTML and Markdown with an `llms.txt` under `dist/docs/`,
which the Caddy block serves - a change to that block needs `setup.sh` re-run).
One hostname per chain: the app reads its network from the hostname, Caddy routes each
`/api` to that chain's indexer (sepolia 8788, mainnet 8789, base 8790, robinhood 8791).
The apex is the chain picker until Ethereum's adapter is upgraded. Caddy issues certificates on first request, so each
name must resolve before it is served. `adapter.ens8004.xyz` (GoDaddy) and the
sslip.io name keep working as aliases of testnet.

## Moving an existing box to the two-hostname setup

Re-run `deploy/setup.sh` (idempotent). It swaps the single `adapter-indexer`
unit for the `adapter-indexer@` template, replaces our block at the end of the
shared Caddyfile with the current `Caddyfile.adapter`, validates, reloads, and
starts `adapter-indexer@sepolia`. The sudoers file changes too, so run it as
root (or as deploy with a sudo password), not through the GitHub Action.

## Cutover to the hub (once, needs sudo)

The hub opens the same `data/<network>.sqlite` files the per-chain indexers have open, and
each file is locked by one process. Re-running `deploy/setup.sh` does the whole cutover: it
installs `Caddyfile.adapter` (the apex and `stats.` move to 8792, `robinhood.` and `base.`
redirect to the apex on the same path), disables `@robinhood`/`@base`/`@mainnet`, then enables
`@hub` and waits for its API. The files carry over: no re-index, only what came after their
checkpoints. Check `curl -s http://127.0.0.1:8792/api/overview` lists both chains as `live`.

Do this straight after the deploy that ships the multichain app: that build treats the apex as
the explorer for every mainnet, which needs the hub behind it.

While the hub starts the mainnet sites show the plain shell (Caddy's `handle_errors`), seconds
at most. To go back: disable the hub, re-enable the two units, restore the previous Caddyfile
(`/etc/caddy/Caddyfile.bak.*`).

## ens8004.xyz (retired 27 Dec 2026)

ens8004.xyz was a separate app on this box (`/srv/ens8004`, the `ens8004` unit on port 3001,
repo `unruggable-labs/ens-adapter-8004`). What it did is in Adapterscan now: the wizard binds ENS
names, profiles say when a name's token has been left behind, and the hub serves the manifests
(`indexer/src/ens.ts`). Two things of it keep working, from the `ens8004.xyz` block in
`deploy/Caddyfile.adapter`: the manifest URLs its agents carry on-chain
(`/api/manifest/<tokenContract>/<tokenId>`, served by the hub - never remove that) and links to
`/agents/<name>`. Every other path redirects to adapterscan.com/ens, the page for ENS names.

What the cutover did: before it, every ENS-bound agent's manifest on adapterscan.com was diffed
against ens8004.xyz's (identical, bar the ENSv2 tokens the old app never served). Then ens8004's
own Caddy blocks (`ens8004.xyz` and its `178-105-235-22.sslip.io` fallback) were removed from the
top of `/etc/caddy/Caddyfile` and ours installed, the `ens8004` unit was stopped and disabled,
`ENSWHOIS_API_KEY` was put in `/etc/adapter.env`, and the old repo's Deploy workflow was disabled
(a deploy from there would start the old app again).

Left in place until someone removes them: `/srv/ens8004`, `/etc/ens8004.env`, the unit file and
its Postgres database. To go back: restore `/etc/caddy/Caddyfile.bak.1798374238`, reload Caddy,
`sudo systemctl enable --now ens8004`.

## Mainnet

The Ethereum proxy `0xde152AfB7db5373F34876E1499fbD893A82dD336` is on v0.0.17 since block
26285388 (Safe nonce 3, tx 0xd94bed0c…3470); that is serve.ts's default cutover, and events
before it are the older scheme. The hub runs it with the others: nothing to set
(`MAINNET_FROM_BLOCK=` and `MAINNET_RPC_URL=` in `/etc/adapter.env` override, PublicNode by
default). PublicNode's free tier refuses log queries far behind the head, so if the hub is down
for days, Ethereum's catch-up needs a `MAINNET_RPC_URL` with archive access.

## Deploys

A deploy is started by hand: run the Deploy workflow (`.github/workflows/deploy.yml`,
`workflow_dispatch`) on `main`. A push only runs the checks (`verify.yml`), which the deploy
runs again first. It then does this:
ssh in as `deploy`, build the app beside the one being served (`/srv/adapter/app.build`) and
swap it in whole, `npm ci` only where a lockfile changed, then restart the indexer instances
one at a time, the testnet first (allowed passwordlessly via `/etc/sudoers.d/adapter`). Each
must answer `/api/ready` with 200 before the next is touched; a deploy that fails there stops,
and prints the commit to go back to.
To roll back, run Deploy again with that commit in the `sha` box.

## Reading every holder again

`REREAD_HOLDERS=<label>` in `deploy/rpc-ingestion.env` queues every record's holder for a fresh
read, once per chain: holders only, a hundred to a Multicall3 call, from the enrichment
allowance. The queue is kept in the chain's SQLite file, so it carries on across restarts, and
the log says `Holders: reading all N again` and `Holders: every record's holder has been read
again`. The label is remembered: the same one does nothing, a new one (use the date) asks again.

## Two processes

An instance can run as two processes. `adapter-indexer@<name>` folds the chain, runs the worker
and writes the chains' SQLite files, as it always did. `adapter-api@<name>` answers every request
from those files and holds nothing else (`indexer/src/reader.ts`), so it starts in a second or
two and a restart of the indexer - a deploy, a crash, a reorg's refold - is not an outage.

It is off until switched on, and with it off nothing changes:

1. `ADAPTER_SPLIT=1` in `/etc/adapter.env`. The indexer then answers on its port + 100 (8888,
   8892, localhost only, for its own health) and leaves the public port to the API.
2. `deploy/setup.sh` as root. It installs `adapter-api@.service` and the sudoers lines that let
   the deploy restart it, restarts each indexer, then starts each API.

It has been on since 21 Dec 2026 (done by hand that day; `setup.sh` does the same).

To go back: remove the line and run `setup.sh` again. It stops the API units and the indexers
take the public ports back.

The API asks the worker for things by leaving rows in `data/<chain>.sqlite.requests` (a card
that is out of date, the names of the tokens on a page), and shows the indexer's status from
`data/<chain>.sqlite.status.json`, which the indexer replaces every five seconds. If that file
goes 90 seconds without being written, `/api/ready` and `/api/health` say the indexing process
has stopped reporting, and the site keeps serving what is stored. Both sit beside the chain's file, not in
it: the API keeps what it has read until the chain's file changes, and these change all the time.

## Many requests at once

The API is Node: one thread a process, and a SQLite read holds that thread until it is done. So
what it can answer at once is set by how long an answer takes, and three things keep that short.

- **Answers are kept.** The process that answers from the files keeps each API answer until one of
  its chains' files changes, five seconds at most (`KeptAnswers`, `indexer/src/server.ts`): the same
  question from many callers is worked out once. Each 200 has an `ETag`, and a caller who sends it
  back gets a 304 and no body. `Cache-Control` says a shared cache may hand an answer on for a few
  seconds (`s-maxage=5`); there is no such cache in front today, and Caddy keeps none.
- **Pages are kept the same way**: a page's HTML with its tags and plain summary, for the same five
  seconds or until a file changes.
- **Stats are counted from memory.** The event log's facts are read into memory once, a tenth of
  a second, and again only when the log changes (`Facts`, `indexer/src/stats.ts`); every count is
  then a loop over them. The SQL that says what each count means is still there, the tests hold
  the two to the same answers, and a log past two million events is counted by the SQL. The
  answers are also kept until the log changes (`keptStats`, `indexer/src/service.ts`), and the
  page asks for a chain's whole view in one request (`/api/stats/page`).
- **Stats are worked out on a thread of their own.** Making a chain's stats afresh, each time its
  log changes, is a second and a half of Ethereum's (it was four before the projects table was
  added up from the identities' own columns). On the thread that answers requests that was a
  second and a half of nothing else answered; each API process now has a second thread for it
  (`stats-aside.ts`, `stats-thread.ts`), which opens the files for itself and answers with the
  same code. If the thread isn't up or takes over thirty seconds the process answers itself, as
  before, and `stats_thread` warns. `STATS_THREAD=0` turns it off. Measured on the box
  (31 Dec 2026): the slowest of the ordinary requests made while Ethereum's stats were being
  made was 1.65 s without the thread and 0.04 s with it.
- **Several processes.** `API_WORKERS=2` in `/etc/adapter.env` makes each `adapter-api@` unit two
  processes on its one port (the kernel deals connections between them), so a slow answer holds up
  one of them and there are two threads. Each allows its share of a caller's rate limit. A file
  has one writer and any number of readers, so this is safe at any number; the box has 4 vCPUs
  shared with the indexers, so 2 is what fits. The unit's `MemoryMax` covers all of them.

`cd indexer && npm run loadtest -- http://127.0.0.1:8792` on the box says what the API answers a
second, route by route (`scripts/loadtest.ts`). It is real load on the live site: keep it short.
Run it before and after a change to how requests are answered. 27 Dec 2026, 20 callers at once,
one process, nothing kept: a profile 2,300 a second; a page of identities 76; the overview 53; the
collections page 10; search 7; a page of identities 5,000 rows in, 4.

## Health checks

Two endpoints, for two askers.

`/api/ready` is the plain yes or no a deploy waits on: 200, or 503. It is open, and says only
`{"ready": true|false}` - except to the box itself, which is also told why (a chain that could
not start, a poll overdue, a first sync that won't finish, the request allowance spent, the
watcher failing six scans in a row, the heap near its limit, the disk over 90%).

`/api/health` is for a monitor outside the box (`indexer/src/health.ts`). It needs
`Authorization: Bearer <HEALTH_TOKEN>`: 401 and an empty body without it, 503 and an empty body
if `HEALTH_TOKEN` isn't set at all. It answers 200 when the overall `status` is `pass` or
`warn` and 503 when it is `fail`, with one entry in `checks` for each thing the site needs. The
answer is kept 15 seconds, reads only what is already known, and makes no RPC request.

The monitor reads `status` and `failing` (the keys of the checks that fail, comma separated, or
`none`); it doesn't know the list, so a check can be added here without telling it.

| Check | What it is | When it isn't `pass` |
| --- | --- | --- |
| `database_<chain>` | The chain's SQLite file answers a query | `fail`: the file can't be read. Nothing about that chain can be shown |
| `indexer_<chain>` | The poll for new events (every minute) | `warn` past 150 s, `fail` past 300 s or never: new registrations and reviews on that chain aren't appearing. The detail says if it is the RPC allowance |
| `tables_<chain>` | New events being written as rows the API reads (every second) | `warn` past 60 s, `fail` past 300 s: the site is showing an older registry than the indexer has |
| `status_<chain>` | The indexing process saying how it is (every 5 seconds) | `warn` past 30 s, `fail` past 90 s: the process has stopped or hung. Every other job of that chain goes stale with it |
| `watcher_<chain>` | The scan of bound contracts that keeps holders current (every 5 minutes) | `warn` past 450 s, and never worse: the site runs, with holders that may be out of date |
| `worker_<chain>` | The loop that reads holders and cards | `warn` past 60 s, never worse: new profiles have no name or picture yet |
| `tokens_<chain>` | The listing of collections' tokens (every 30 seconds) | `warn` past 150 s, never worse. Also late while the enrichment allowance is busy with cards |
| `requests_<chain>` | Taking what the API asked to have read | `warn` past 60 s, never worse: an out-of-date card stays so when its profile is viewed |
| `table_check_<chain>` | The check of rows against the registry (every minute) | `warn` past 180 s, never worse: the backstop isn't running |
| `timestamps_<chain>` | The backfill of block times, when it is switched on | `warn` past 450 s, never worse |
| `ens_mainnet` | The reading of ENS names behind bound tokens, whether anyone still controls each, and their manifests (every minute, Ethereum only) | `warn` past 150 s, never worse: new ENS-bound agents have no name or manifest yet, and a name that was stranded or changed hands isn't flagged. Also late while the enrichment allowance has no room for it |
| `enswhois_names` | api.enswhois.com again, asked by the API for the .eth names a wallet holds: the create page's list to pick from (`/api/ens-names/<address>`, `indexer/src/ens-names.ts`) | `warn` after 3 failed lookups in a row, never worse: the create page still takes a typed name. Uses the same `ENSWHOIS_API_KEY`; without it the whole box shares enswhois's 5 requests a minute. A key enswhois rejects is a `warn` on both checks: the asking carries on without it |
| `enswhois_mainnet` | api.enswhois.com, asked for the name behind a v1 ENS token (a hash, which the chain can't reverse) | `warn` after 3 failed lookups in a row, never worse: new v1 ENS-bound agents wait for their name and manifest. Everything already read is served as it is. Judged by how its last lookups went, not by a probe, since it is only asked when a new name turns up. `ENSWHOIS_API_KEY` in `/etc/adapter.env` lifts its 5-a-minute limit |
| `stats_thread` | The thread each API process works the stats out on (`indexer/src/stats-aside.ts`), in whichever process answered the check | `warn`, never worse: stats are still answered, by the process itself, and its other answers wait while they are |
| `tables` | The list tables the API reads | `fail`: they aren't built (a moment during a deploy, or the indexer hasn't started) |
| `api` | The identities list, asked in process as a page asks it | `fail`: the API isn't answering lists |
| `disk` | Space where the data lives | `warn` at 80%, `fail` at 90%: a full disk stops every write |
| `memory` | This process's heap against its limit | `warn` at 85%: it will be restarted soon, which takes seconds |
| `cache_prune` | The six-hourly prune of the ipfs/ar cache | `warn` past 7 hours, never worse: the cache is growing unchecked |

A job's last success is carried over a restart, so a deploy is not an alert. The jobs are the
ones named in `JOBS` (`indexer/src/runtime.ts`); a new one gets its check by being named there.

There is no separate RPC check: asking would spend the allowance, and a poll that succeeded is
the evidence that the RPC answers. Each instance answers for its own chains: adapterscan.com for
the mainnets, testnet.adapterscan.com for Sepolia.

`HEALTH_TOKEN` goes in `/etc/adapter.env` (`deploy/adapter.env.example`); make one with
`openssl rand -hex 32`. Both processes of an instance read that file.

## RPC spending boundaries and stored-data-only operation

The indexer now requires an explicit `RPC_DAILY_REQUEST_LIMIT` to perform RPC work. Unset or
zero means **stored-data-only mode**: existing SQLite logs are replayed, the API and stats remain
available, chain status is `paused`, and preflight, ingestion, watchers, timestamps and advisory
workers make no RPC requests. `ADAPTER_OFFLINE=1` forces this mode even with a positive limit.
Changing these environment settings requires a service restart; do not restart production as
incident containment without authorization.

Before enabling reads, choose the daily request allowance from the provider's method pricing and
the account's remaining credits. This limit counts **outbound JSON-RPC requests**, not billed
credits or dollars. A JSON-RPC batch consumes one allowance unit per member. Failed outbound
attempts also count. Automatic viem transport retries are disabled.

`RPC_MINUTE_REQUEST_LIMIT` defaults to 120. Both limits apply across the chains and indexer
processes sharing a ledger file. The mainnets count in `data/rpc-usage.sqlite`; the testnet
instance counts on its own, in `data/rpc-usage-testnet.sqlite`, against its own limits in
`/etc/adapter.env`. Counters are reserved atomically before network I/O, survive restarts, and the daily allowance resets at midnight UTC. Reaching a
limit does not delete state or stop the API; subsequent RPC attempts are rejected locally. The
overview's chain status includes the shared `rpcBudget` counters. This guard covers this indexer,
not other applications sharing a provider key.

Full-range startup recounts are disabled unless `VERIFY_BACKFILL=1` explicitly enables that
maintenance operation; those requests still consume the same allowance. Metadata gaps use the
normal daily refresh cadence (six hours for completely absent cards), rather than two-minute
full-chain rereads. Ownership refreshes are scheduled independently from card refreshes.

### Ingestion-only recovery policy

`rpc-ingestion.env` is a non-secret, versioned policy for the hub: 62,000 requests/day,
60 requests/minute shared across all three chains, and a minimum 60-second ingestion interval.
Enrichment runs in `events` mode on 30,000 requests/day (8,000 until 31 Dec 2026, when a 9,000-record day spent it by five in the morning three days running) and 30 a minute (the watcher's scans and
the reads for new or changed records - a batch of ten new records is about 22 calls); ingestion
keeps the rest. It does not enable full-history recounts; the timestamp backfill is on for
the Base blocks stored before timestamps were kept (see the file) and goes back to zero after. The hub drop-in loads this file after `/etc/adapter.env`,
so its values override any set there - edit the policy, not adapter.env.
Install it as an additional `EnvironmentFile` in a hub-specific systemd drop-in only after
explicitly authorizing live RPC reads. It supplements the private endpoint configuration;
it never contains provider URLs or keys. A positive allowance is not enabled merely by
installing or deploying this repository.

The request ledger now reserves independent `ingestion`, `enrichment`, and `maintenance`
allowances. `RPC_ENRICHMENT_DAILY_LIMIT` / `RPC_ENRICHMENT_MINUTE_LIMIT` and
`RPC_MAINTENANCE_DAILY_LIMIT` / `RPC_MAINTENANCE_MINUTE_LIMIT` default to zero. Their
allocations are subtracted from the global allowance to reserve the rest for ingestion;
allocations that exceed the global limits are rejected. The overview includes the allocations,
remaining amounts and actual call counts grouped by chain, workload, purpose and RPC method.
Legacy ledger usage is migrated without refunding spent requests.

`ENRICHMENT_MODE=events` enables only new/changed records, with a small single worker.
`bulk` explicitly enables registry-wide enrichment; keep it off during recovery. Successful
metadata URI lookups are persisted additively with cards, so later document reads reuse those
URIs instead of repeating RPC calls.

A change to what a card holds bumps `CARD_VERSION` (`indexer/src/images.ts`). Cards an earlier
version stored are out of date, not dropped: they are still shown, and nothing sweeps them. A view
of a profile queues one read of its card (the API marks the record `cardStatus: "updating"` and
the page says so), and `CARD_BACKFILL_PER_HOUR` reads the rest slowly while the worker is idle -
that many cards an hour per chain, newest first, 0 or unset for none. A card with its URIs stored
costs no chain read; one stored before 3 Nov 2026 has none and costs up to two (token URI,
registry URI). Both stay inside the enrichment allowance. Startup chain validation runs
in the background, so an RPC outage leaves the stored-data API available.

`RPC_MIN_GAP_MS` paces each chain's requests at most one per that many milliseconds (default 0,
no pacing). A backfill otherwise bursts hundreds of header reads in seconds and trips a provider's
rate limit, then sits out the penalty; `RPC_MIN_GAP_MS=150` keeps it under about 7 a second.

### Re-syncing a chain on a paid RPC

Set the endpoint in `/etc/adapter.env` (`MAINNET_RPC_URL` etc.) and raise the limits for the
duration in a drop-in that loads *after* the policy - the policy file is overwritten by every
deploy, a drop-in is not:

```
sudo tee /etc/adapter-resync.env >/dev/null <<END
RPC_DAILY_REQUEST_LIMIT=100000
RPC_MINUTE_REQUEST_LIMIT=300
RPC_MIN_GAP_MS=150
END
printf "[Service]\nEnvironmentFile=/etc/adapter-resync.env\n" | sudo tee /etc/systemd/system/adapter-indexer@hub.service.d/95-resync.conf >/dev/null
sudo systemctl daemon-reload && sudo systemctl restart adapter-indexer@hub
```

Remove the two files, reload and restart when the chain shows `live` again.

For a time-bounded trial, set `RPC_READS_UNTIL` to an absolute ISO UTC timestamp. The guard
rejects outbound requests after that time even if requests remain and the service restarts.
Per-workload and global daily limits still apply. This is optional for the sustained policy.

## Operational release gate

Pushes run `Verify`; they no longer deploy. Run the `Deploy` workflow manually on main after reviewing the change. It runs the same tests and TypeScript checks before SSH deployment. Existing running services are unaffected by this workflow change.

For recurring paid work, include a cost estimate and bounded-trial evidence in the release review. Baseline ingestion at three requests per chain per minute across three chains is 12,960 requests/day; the 20,000/day cap leaves 7,040 for startup, catch-up and unusual activity. This is a request estimate, not a provider billing guarantee. Metadata enrichment and maintenance remain allocated zero in `rpc-ingestion.env`.

Infrastructure follow-up: configure protected main with the Verify status required; restrict production deployment credentials and budget policy changes; configure provider-side spend limits/alerts where supported. Repository instructions and workflow checks cannot prevent an administrator from bypassing them. These account settings require separate configuration and are not established merely by committing this repository.
