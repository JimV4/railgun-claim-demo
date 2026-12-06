#!/usr/bin/env bash
# One-shot: fresh Hardhat node → Railgun test deploy → production vkeys → demo
set -euo pipefail
cd "$(dirname "$0")"
[ -d railgun-contract/node_modules ] || { echo "Run ./setup.sh first." >&2; exit 1; }
pkill -f "hardhat node" 2>/dev/null || true
(cd railgun-contract && npx hardhat node > ../hardhat-node.log 2>&1 &)
until grep -q "Started HTTP" hardhat-node.log 2>/dev/null; do sleep 1; done
(cd railgun-contract && npx hardhat deploy:test --network localhost > ../deploy.log 2>&1)
node install-prod-vkeys.cjs
node demo.cjs 2>&1 | grep -v -e ExperimentalWarning -e trace-warnings
