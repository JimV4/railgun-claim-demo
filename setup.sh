#!/usr/bin/env bash
# One-time setup after cloning: installs the demo's npm packages, fetches Railgun's
# contracts at the pinned commit, adds the demo contract SC and installs their packages.
set -euo pipefail
cd "$(dirname "$0")"

RAILGUN_REPO=https://github.com/Railgun-Privacy/contract.git
# Last commit that still deploys Relay Adapt (removed from main in July 2026)
RAILGUN_COMMIT=be043053eac039d896918a8495c24545508a983c

for cmd in git node yarn; do
  command -v "$cmd" >/dev/null || { echo "✗ '$cmd' not found. See README → Prerequisites." >&2; exit 1; }
done
NODE_MAJOR=$(node -p 'process.versions.node.split(".")[0]')
[ "$NODE_MAJOR" -ge 20 ] || { echo "✗ Node $(node -v) is too old: use Node 20 or newer." >&2; exit 1; }

echo "▸ Installing demo dependencies (Railgun wallet SDK, ethers, snarkjs…)"
yarn install --frozen-lockfile

if [ ! -d railgun-contract ]; then
  echo "▸ Cloning Railgun contracts at ${RAILGUN_COMMIT:0:7}"
  git clone --quiet "$RAILGUN_REPO" railgun-contract
  git -C railgun-contract checkout --quiet "$RAILGUN_COMMIT"
else
  echo "▸ railgun-contract/ already exists: not cloning it again"
fi

echo "▸ Adding the task contract SC (contracts/RewardContract.sol)"
mkdir -p railgun-contract/contracts/demo
cp contracts/RewardContract.sol railgun-contract/contracts/demo/RewardContract.sol
cp pinned/railgun-contract.yarn.lock railgun-contract/yarn.lock

echo "▸ Installing Railgun contract dependencies (Hardhat, test circuits…)"
(cd railgun-contract && yarn install --frozen-lockfile)

echo "▸ Compiling contracts"
(cd railgun-contract && npx hardhat compile)

echo "✓ Setup done. Run the demo with: ./run.sh"
