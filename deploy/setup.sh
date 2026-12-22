#!/usr/bin/env bash
# One-time bootstrap for the adapter stack on the ens8004 Hetzner box.
#
# Run either as the deploy user (asks for its sudo password) or directly as root
# (e.g. via the Hetzner web console) — file ownership lands on deploy either way:
#
#   curl -fsSL https://raw.githubusercontent.com/unruggable-labs/agent-adapter-app/main/deploy/setup.sh | bash
#
# Idempotent: safe to re-run. Subsequent deploys are handled by the GitHub Action.
set -euo pipefail

REPO=https://github.com/unruggable-labs/agent-adapter-app.git
BRANCH=main
DIR=/srv/adapter

if [ "$(id -u)" -eq 0 ]; then
  SUDO=""
  as_deploy() { runuser -u deploy -- bash -c "$1"; }
else
  SUDO="sudo"
  as_deploy() { bash -c "$1"; }
fi

echo "== 1/6 repo =="
if [ ! -d "$DIR/.git" ]; then
  $SUDO mkdir -p "$DIR"
  $SUDO chown deploy:deploy "$DIR"
  as_deploy "git clone --branch $BRANCH $REPO $DIR"
else
  as_deploy "git -C $DIR fetch origin $BRANCH && git -C $DIR reset --hard origin/$BRANCH"
fi

echo "== 2/6 build =="
# The site may be live while this runs, so it is done the way a deploy does it
# (.github/workflows/deploy.yml): dependencies are installed only where the lockfile changed
# since the install that is there (npm ci empties node_modules first, under a running process),
# and the app is built beside the one being served and swapped in whole (a build empties its
# dist first, and one that fails must leave the site as it was).
DEPS='want=$(sha256sum package-lock.json | cut -d" " -f1); if [ -d node_modules ] && [ "$(cat node_modules/.lock-sha256 2>/dev/null)" = "$want" ]; then echo "  dependencies unchanged"; else npm ci --no-audit --no-fund 2>&1 | tail -2; echo "$want" > node_modules/.lock-sha256; fi'
as_deploy "cd $DIR/indexer && $DEPS"
as_deploy "mkdir -p $DIR/app.build && find $DIR/app.build -mindepth 1 -maxdepth 1 ! -name node_modules -exec rm -rf {} + && git -C $DIR archive HEAD app | tar -x -C $DIR/app.build --strip-components=1"
# The box's own build settings (the wallet-connect project id) are not in git: they live beside the live app.
as_deploy "cd $DIR && for f in app/.env*.local; do if [ -f \"\$f\" ]; then cp -p \"\$f\" app.build/; fi; done"
as_deploy "cd $DIR/app.build && $DEPS && VITE_SEPOLIA_API=/api npm run build 2>&1 | tail -3 && test -f dist/index.html"
as_deploy "cd $DIR && rm -rf app/dist.new app/dist.old && cp -a app.build/dist app/dist.new && { [ ! -d app/dist ] || mv app/dist app/dist.old; } && mv app/dist.new app/dist && rm -rf app/dist.old"

echo "== 3/6 sudoers (validated before install) =="
visudo -cf "$DIR/deploy/adapter.sudoers"
$SUDO install -m 0440 "$DIR/deploy/adapter.sudoers" /etc/sudoers.d/adapter

echo "== 4/6 systemd unit (one instance per network) =="
$SUDO install -m 0644 "$DIR/deploy/adapter-indexer@.service" /etc/systemd/system/adapter-indexer@.service
# The process that answers requests from the chains' files. Installed always; enabled below only with ADAPTER_SPLIT=1.
$SUDO install -m 0644 "$DIR/deploy/adapter-api@.service" /etc/systemd/system/adapter-api@.service
# The pre-template single unit, if this box still has it.
if [ -f /etc/systemd/system/adapter-indexer.service ]; then
  $SUDO systemctl disable --now adapter-indexer.service || true
  $SUDO rm -f /etc/systemd/system/adapter-indexer.service
fi
$SUDO systemctl daemon-reload

echo "== 5/6 caddy site block =="
# Our block sits at the end of the shared Caddyfile. Cut from its marker (or the pre-marker
# header) to end of file and append the current version, so re-runs replace rather than stack.
$SUDO cp /etc/caddy/Caddyfile "/etc/caddy/Caddyfile.bak.$(date +%s)"
$SUDO awk '/^# --- adapterscan \(managed by deploy\/setup.sh/ || /^adapter.ens8004.xyz, adapter.178-105-235-22.sslip.io \{/ { exit } { print }' \
  /etc/caddy/Caddyfile > /tmp/Caddyfile.adapterscan
cat "$DIR/deploy/Caddyfile.adapter" >> /tmp/Caddyfile.adapterscan
$SUDO caddy validate --config /tmp/Caddyfile.adapterscan
$SUDO install -m 0644 /tmp/Caddyfile.adapterscan /etc/caddy/Caddyfile
$SUDO systemctl reload caddy

echo "== 6/6 services =="
# Sepolia runs alone; the mainnets run in the hub (see serve.ts). A chain's event log is locked by
# the process that has it open, so the per-chain mainnet units from before the hub are retired
# first. Ports: sepolia 8788, hub 8792.
start_indexer() { # name port - a start replays the chain, so wait for the API rather than a fixed sleep
  $SUDO systemctl enable --now "adapter-indexer@$1"
  for i in $(seq 1 24); do
    if curl -fsS "http://127.0.0.1:$2/api/overview" 2>/dev/null; then echo; return 0; fi
    [ "$($SUDO systemctl is-active "adapter-indexer@$1" || true)" = "failed" ] && break
    sleep 5
  done
  echo "adapter-indexer@$1 did not come up; last log lines:"; $SUDO journalctl -u "adapter-indexer@$1" -n 20 --no-pager; return 1
}
for NET in robinhood base mainnet; do $SUDO systemctl disable --now "adapter-indexer@$NET" 2>/dev/null || true; done
if grep -qs '^ADAPTER_SPLIT=1' /etc/adapter.env; then
  # Two processes an instance: the indexer writes the files and steps off the public port (to
  # port + 100); the API reads them and takes it. The indexer goes first, so the port is free.
  split() { # name port
    $SUDO systemctl enable "adapter-indexer@$1" "adapter-api@$1"
    $SUDO systemctl restart "adapter-indexer@$1"
    for i in $(seq 1 36); do
      if curl -fsS -o /dev/null "http://127.0.0.1:$(($2 + 100))/api/overview" 2>/dev/null; then break; fi
      sleep 5
    done
    $SUDO systemctl restart "adapter-api@$1"
    for i in $(seq 1 12); do
      if curl -fsS "http://127.0.0.1:$2/api/ready" 2>/dev/null; then echo; return 0; fi
      sleep 2
    done
    echo "adapter-api@$1 did not come up; last log lines:"; $SUDO journalctl -u "adapter-api@$1" -u "adapter-indexer@$1" -n 30 --no-pager; return 1
  }
  split sepolia 8788
  split hub 8792
  echo "== done: each instance is an indexer (port + 100) and an API (the public port) =="
  exit 0
fi
$SUDO systemctl disable --now adapter-api@sepolia adapter-api@hub 2>/dev/null || true
start_indexer sepolia 8788
start_indexer hub 8792
echo "== done: testnet.adapterscan.com is Sepolia; adapterscan.com is every mainnet the hub runs =="
