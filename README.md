# Private ClaimReward via Railgun — local end-to-end demo

Everything runs on a local Hardhat chain against **Railgun's own contracts**
(`Railgun-Privacy/contract`, deployed with their `deploy:test` task) and uses
**Railgun's wallet SDK** (`@railgun-community/wallet` 10.9.1 / engine 9.9.1, pinned in `yarn.lock`) for keys,
shield requests, scanning, zk-SNARK proofs and the broadcaster fee.
The only contract written here is the task contract `SC`.

## Prerequisites

- **macOS or Linux** (on Windows, use WSL)
- **Node.js 20 or newer** (tested with Node 26). Install it with [nvm](https://github.com/nvm-sh/nvm): `nvm install 22`
- **Yarn 1** (classic): `npm install -g yarn`, or `corepack enable`
- **git**
- Internet access for the first run: packages from npm, Railgun's contracts from GitHub,
  Railgun's test circuits from IPFS, and the production circuit artifacts (~20 MB),
  which the SDK downloads into `.artifacts/` on first use

## Setup (once)

```bash
git clone <this-repo-url> railgun-claim-demo
cd railgun-claim-demo
./setup.sh
```

`setup.sh`:
1. installs the demo's packages (`yarn install --frozen-lockfile`)
2. clones [`Railgun-Privacy/contract`](https://github.com/Railgun-Privacy/contract) into
   `railgun-contract/` and checks out commit `be04305` (see *Setup notes*)
3. copies the task contract `contracts/RewardContract.sol` into
   `railgun-contract/contracts/demo/`
4. installs Railgun's Hardhat packages using the pinned lockfile in `pinned/`, then compiles

Railgun's contracts are not included in this repo: `setup.sh` downloads them.

## Run

```bash
./run.sh
```

`run.sh` starts a fresh Hardhat node, deploys Railgun, installs the production
verifying keys (see *Setup notes*), and runs `demo.cjs`. Re-running only the demo
on the same node: `node demo.cjs`. A full sample run is in `sample-output.txt`.

## Files

| File | What it is |
|---|---|
| `contracts/RewardContract.sol` | **SC**: holds 100 ETH, `register(nym)`, `claimReward(nym, req, f_R, σ)`. `setup.sh` copies it into `railgun-contract/contracts/demo/` |
| `setup.sh` | One-time setup: installs packages, fetches Railgun's contracts at `be04305`, compiles |
| `run.sh` | Starts a fresh Hardhat node, deploys Railgun, installs the production vkeys, runs the demo |
| `pinned/railgun-contract.yarn.lock` | Exact package versions for `railgun-contract/` |
| `demo.cjs` | Plays Client, Relayer, Broadcaster and an Observer, printing 🌐 PUBLIC / 🔒 PRIVATE for each step |
| `install-prod-vkeys.cjs` | Installs Railgun's production verifying keys through Railgun governance |
| `railgun-deploy.json` | Addresses of the local Railgun deployment |

## Actors

| Actor | Public identity | Secrets |
|---|---|---|
| Client `C_i` | `nym_i` (pseudonym registered in SC) | mnemonic → Railgun spending / viewing / nullifying keys; `sk_nym`; fresh `addr_new` (HD path `m/44'/60'/0'/0/7`) |
| Relayer `R` | its EOA (pays gas for `claimReward`) | — |
| SC | contract address, ETH balance | — |
| Broadcaster `B` | its EOA (pays gas for the unshield); its `0zk` address (advertised on Waku) | its Railgun keys |
| Railgun pool `RP` | RailgunSmartWallet proxy + Relay Adapt | — |

## Step by step

### Phase 8a — private ClaimReward (shield into Railgun)

**Step 1 — SC deployed with 100 ETH; owner registers `nym_i`.**
🌐 SC address, its balance, `registered[nym_i] = true`.

**Step 2 — Client builds the `ShieldRequest` off-chain** (`ShieldNoteERC20` from the engine):
- picks random `r`, computes `npk = Poseidon(MPK_i, r)`
- encrypts `r` to its own viewing key → `encryptedBundle`, `shieldKey`
- signs `σ_i = Sign(sk_nym, H(chainId, SC, nym_i, req, f_R))`
- sends `{nym_i, req, f_R, σ_i}` to the Relayer (off-chain)

🔒 `MPK_i`, `r`, viewing key, `sk_nym`, the client's `0zk` address.
`npk` will be public but looks random: it can't be linked to `MPK_i` without `r`.

**Step 3 — Relayer calls `SC.claimReward(...)` and pays gas.** SC checks
`registered[nym_i]`, not yet claimed, and `σ_i`. It then:
1. pays `f_R` (0.005 ETH) to the Relayer,
2. wraps 0.995 ETH → WETH,
3. calls `Railgun.shield([req])`.

Railgun takes its 0.25% fee and appends the commitment.

🌐 The Relayer's address, `nym_i`, the whole `req` (`npk`, token, value, ciphertext),
`f_R`, `σ_i`; the `Shield` event (leaf index, `npk`, value 0.9925125 WETH, fee).
🔒 Which `0zk` owns the new note.

**Step 4 — Client scans** the chain with its viewing key (`refreshBalances`),
decrypts `r` and finds its 0.9925125 WETH note. On mainnet it would also wait for
the PPOI standby period here. The Hardhat network has no POI.

### Phase 8b — Redeem (unshield to a fresh address)

**Step 5 — Client builds `tx_redeem`** (`generateUnshieldBaseTokenProof` +
`populateProvedUnshieldBaseToken`):
- spends its note
- unshields `v` to `addr_new` through Relay Adapt (WETH → ETH)
- adds a **fee note of 0.01 WETH for the Broadcaster's `0zk`**, encrypted to B's viewing key
- the zk-SNARK proof covers all outputs; `minGasPrice` and the Relay Adapt parameters (which contain `addr_new`) are bound to it

It then sends `tx_redeem` to the Broadcaster (over Waku in production; a function call here).
🔒 Spending key, which note is spent, the client's `0zk` address.

**Step 6 — Broadcaster checks its fee and submits.**
`extractFirstNoteERC20AmountMapFromTransactionRequest` decrypts the fee note
with B's viewing key → 0.01 WETH ✓. B then sends `tx_redeem` from its own EOA
and pays gas.
🌐 B's EOA → `RelayAdapt.relay()`, `Nullified` (a nullifier, not linkable to any
commitment), `Unshield` (amount, fee), `Transact` (new commitments + ciphertexts),
WETH withdrawal, internal ETH transfer RelayAdapt → `addr_new`.
🔒 The fee amount inside B's note, and that the new commitment belongs to B.

**Step 7 — Results.** `addr_new` holds ≈0.98 ETH and has **nonce 0**: it never
sent a transaction. The client's shielded balance is 0 and the Broadcaster's is
0.01 WETH. SC's balance is 99 ETH.

**Checks that must fail (all pass):**

| Attempt | Reverts with |
|---|---|
| Relayer raises `f_R` | `SC: bad signature` |
| Relayer swaps `npk` to redirect the reward | `SC: bad signature` |
| Broadcaster swaps `addr_new` for its own address | `RelayAdapt: AdaptID Parameters Mismatch` |
| Relayer replays `claimReward` | `SC: already claimed` |
| Broadcaster replays `tx_redeem` | `RailgunLogic: Note already spent` |

**Step 9 — Observer view.** The script lists every transaction and event since
SC was deployed, using only public chain data, then runs linkability checks.

## Public vs private — summary

| Data | Public? | Notes |
|---|---|---|
| SC's address and balance | ✅ | |
| `nym_i` | ✅ | in `claimReward` calldata ⚠ (use a ZK membership proof to hide it) |
| Relayer and Broadcaster EOAs | ✅ | they, not the client, appear as `tx.from` |
| `npk`, shielded value, shield fee | ✅ | `npk` is randomised: not linkable to the client |
| Owner of the shielded note | ❌ | needs `MPK_i` and `r` |
| Which note is spent at redeem | ❌ | only a nullifier is published |
| Broadcaster fee amount | ❌ | encrypted note, 0zk → 0zk |
| `addr_new` and the unshielded amount | ✅ | ⚠ amount and timing can link claim and redeem; delay and split withdrawals |
| `addr_new` ↔ SC | ❌ | no transaction connects them; ETH comes from Relay Adapt in B's transaction |
| Client's `0zk` address, keys, mnemonic | ❌ | |

## Setup notes (deviations from a production deployment)

1. **Contracts commit.** Railgun removed Relay Adapt from `main` in July 2026,
   so `railgun-contract` is checked out at `be04305`, the last commit that still
   deploys it.
2. **Addresses.** The SDK's built-in `NetworkName.Hardhat` config expects
   different WETH and Relay Adapt addresses, so `demo.cjs` patches the SDK's
   network config at runtime with `railgun-deploy.json`.
3. **Verifying keys.** `deploy:test` loads keys from Railgun's *test* circuits,
   while the SDK proves with the *production* circuits. `install-prod-vkeys.cjs`
   downloads the production vkeys with the SDK's own downloader (hash-checked)
   and installs them via `Delegator.callContract → setVerificationKey`.
4. **No POI and no Waku.** Hardhat has no Private Proof of Innocence, and
   messages between Client, Relayer and Broadcaster are function calls in one
   process. Each role uses only its own keys.
5. **Gas type.** For broadcaster transactions on Hardhat the SDK requires
   Type-1 (legacy) gas. `minGasPrice` = 1 gwei is bound in the proof, and the
   Broadcaster pays 5 gwei.

## Troubleshooting

| Problem | Fix |
|---|---|
| `Run ./setup.sh first.` | Run `./setup.sh` before `./run.sh` |
| Port 8545 already in use | `run.sh` stops any running `hardhat node`. Stop anything else using port 8545 |
| `./run.sh` hangs at start | Check `hardhat-node.log` |
| Deploy fails | Check `deploy.log` |
| Start from scratch | `rm -rf node_modules railgun-contract .artifacts .engine.db && ./setup.sh` |
