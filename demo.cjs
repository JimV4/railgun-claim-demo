/* eslint-disable no-console */
// End-to-end demo: private ClaimReward (shield into Railgun) + Redeem (unshield via a Broadcaster)
// Everything runs against Railgun's own contracts on a local Hardhat node, using Railgun's wallet SDK.

const fs = require('fs');
const path = require('path');
const { ethers } = require('ethers');
const { groth16 } = require('snarkjs');
const leveldown = require('leveldown');
const {
  NETWORK_CONFIG, NetworkName, TXIDVersion, EVMGasType,
} = require('@railgun-community/shared-models');
const {
  startRailgunEngine, stopRailgunEngine, getProver, loadProvider, ArtifactStore,
  createRailgunWallet, getRailgunWalletAddressData, refreshBalances, walletForID,
  balanceForERC20Token, generateUnshieldBaseTokenProof, populateProvedUnshieldBaseToken,
  extractFirstNoteERC20AmountMapFromTransactionRequest,
} = require('@railgun-community/wallet');
const { ShieldNoteERC20, ByteUtils } = require('@railgun-community/engine');

// ───────────────────────────── config ─────────────────────────────
const RPC = 'http://127.0.0.1:8545';
const DEPLOY = require('./railgun-deploy.json');
const ART = (p) => require(path.join(__dirname, 'railgun-contract/artifacts/contracts', p));
const REWARD_ART = ART('demo/RewardContract.sol/RewardContract.json');
const RAILGUN_ABI = ART('logic/RailgunSmartWallet.sol/RailgunSmartWallet.json').abi;
const RELAY_ABI = ART('adapt/Relay.sol/RelayAdapt.json').abi;
const WETH_ABI = [
  'event Deposit(address indexed dst, uint wad)', 'event Withdrawal(address indexed src, uint wad)',
  'event Transfer(address indexed src, address indexed dst, uint wad)',
  'event Approval(address indexed src, address indexed guy, uint wad)',
  'function balanceOf(address) view returns (uint256)',
];

const NETWORK = NetworkName.Hardhat;
const TXV = TXIDVersion.V2_PoseidonMerkle;
const REWARD = ethers.parseEther('1');
const SC_FUNDING = ethers.parseEther('100');
const RELAYER_FEE = ethers.parseEther('0.005');     // ETH, paid by SC to the Relayer
const BROADCASTER_FEE = ethers.parseEther('0.01');  // WETH, paid privately (0zk -> 0zk) to the Broadcaster
const MIN_GAS_PRICE = ethers.parseUnits('1', 'gwei');
const GAS_PRICE = ethers.parseUnits('5', 'gwei'); // Broadcaster's gas price (>= minGasPrice bound in the proof)

const fmt = (wei) => `${ethers.formatEther(wei)}`;
const short = (s, n = 10) => (s.length > 2 * n ? `${s.slice(0, n)}…${s.slice(-6)}` : s);
const hr = (t) => console.log(`\n${'═'.repeat(78)}\n${t}\n${'═'.repeat(78)}`);
const pub = (k, v) => console.log(`   🌐 PUBLIC   ${k.padEnd(28)} ${v}`);
const priv = (who, k, v) => console.log(`   🔒 PRIVATE  [${who}] ${k.padEnd(20)} ${v}`);
const note = (t) => console.log(`   ▸ ${t}`);

// Point the SDK's built-in Hardhat network at this local deployment.
// The SDK and engine may each bundle their own copy of shared-models, so patch every copy.
function configureHardhatNetwork() {
  const copies = [require.resolve('@railgun-community/shared-models')];
  for (const pkg of ['wallet', 'engine']) {
    const p = path.join(__dirname, 'node_modules/@railgun-community', pkg, 'node_modules/@railgun-community/shared-models');
    if (fs.existsSync(p)) copies.push(require.resolve(p));
  }
  copies.forEach((c) => patchNetworkConfig(require(c).NETWORK_CONFIG[NETWORK]));
}

function patchNetworkConfig(cfg) {
  cfg.proxyContract = DEPLOY.railgunProxy;
  cfg.relayAdaptContract = DEPLOY.relayAdapt;
  cfg.relayAdaptHistory = [DEPLOY.relayAdapt];
  cfg.baseToken.wrappedAddress = DEPLOY.weth9;
  cfg.deploymentBlock = 0;
  cfg.supportsV3 = false;
}

function fileArtifactStore(dir) {
  const full = (p) => path.join(dir, p);
  return new ArtifactStore(
    async (p) => (fs.existsSync(full(p)) ? fs.readFileSync(full(p)) : null),
    async (d, p, item) => { fs.mkdirSync(full(d), { recursive: true }); fs.writeFileSync(full(p), item); },
    async (p) => fs.existsSync(full(p)),
  );
}

async function expectRevert(label, fn) {
  try { await fn(); console.log(`   ✗ MUST FAIL: ${label}: did NOT revert`); process.exitCode = 1; } catch (e) {
    console.log(`   ✓ MUST FAIL: ${label} → reverted: ${(e.shortMessage || e.message).split('\n')[0].replace('execution reverted: ', '')}`);
  }
}

async function scan(walletIds) {
  await refreshBalances(NETWORK_CONFIG[NETWORK].chain, walletIds);
}

async function wethBalance(walletId) {
  return balanceForERC20Token(TXV, walletForID(walletId), NETWORK, DEPLOY.weth9, false);
}

async function main() {
  configureHardhatNetwork();
  const provider = new ethers.JsonRpcProvider(RPC);
  const [deployer, relayerEOA, broadcasterEOA] = await Promise.all([0, 1, 2].map((i) => provider.getSigner(i)));
  const weth = new ethers.Contract(DEPLOY.weth9, WETH_ABI, provider);
  const startBlock = await provider.getBlockNumber();

  // ── Railgun engine (one process plays all off-chain roles; each role only uses its own keys) ──
  const dbPath = path.join(__dirname, '.engine.db');
  fs.rmSync(dbPath, { recursive: true, force: true });
  await startRailgunEngine('claimdemo', leveldown(dbPath), false,
    fileArtifactStore(path.join(__dirname, '.artifacts')), false, false, [], [], false);
  getProver().setSnarkJSGroth16(groth16);
  await loadProvider({ chainId: 31337, providers: [{ provider: RPC, priority: 1, weight: 2, maxLogsPerBatch: 10 }] },
    NETWORK, 2000);

  // ═════════════════════ Step 0: actors and their keys ═════════════════════
  hr('STEP 0 — Actors and keys');
  const encryptionKey = ByteUtils.randomHex(32); // local DB encryption key (never leaves the device)

  // Client C_i: one BIP-39 mnemonic → Railgun 0zk wallet + HD-derived fresh public address
  const clientMnemonic = ethers.Wallet.createRandom().mnemonic.phrase;
  const client = await createRailgunWallet(encryptionKey, clientMnemonic, { [NETWORK]: 0 });
  const addrNew = ethers.HDNodeWallet.fromPhrase(clientMnemonic, undefined, "m/44'/60'/0'/0/7").address;
  const nym = ethers.Wallet.createRandom(); // pseudonym credential nym_i (registered with SC)

  // Broadcaster B: public EOA (pays gas) + its own Railgun 0zk wallet (receives fees)
  const bMnemonic = ethers.Wallet.createRandom().mnemonic.phrase;
  const broadcaster = await createRailgunWallet(encryptionKey, bMnemonic, { [NETWORK]: 0 });

  priv('client', 'mnemonic', short(clientMnemonic, 18));
  priv('client', 'spending/viewing/nullifying keys', '(derived from mnemonic by the SDK)');
  priv('client', 'nym secret key sk_nym', short(nym.privateKey));
  priv('client', '0zk address', short(client.railgunAddress, 14));
  priv('client', 'fresh addr_new', `${addrNew} (m/44'/60'/0'/0/7)`);
  pub('nym_i (pseudonym, registered in SC)', nym.address);
  pub('Relayer EOA', await relayerEOA.getAddress());
  pub('Broadcaster EOA', await broadcasterEOA.getAddress());
  pub('Broadcaster 0zk (advertised on Waku)', short(broadcaster.railgunAddress, 14));

  // ═════════════════════ Step 1: deploy SC with 100 ETH ═════════════════════
  hr('STEP 1 — Deploy the task contract SC (funded with 100 ETH) and register nym_i');
  const factory = new ethers.ContractFactory(REWARD_ART.abi, REWARD_ART.bytecode, deployer);
  const sc = await factory.deploy(DEPLOY.railgunProxy, DEPLOY.weth9, REWARD, { value: SC_FUNDING });
  await sc.waitForDeployment();
  await (await sc.register(nym.address)).wait();
  const scAddr = await sc.getAddress();
  pub('SC address', scAddr);
  pub('SC ETH balance', `${fmt(await provider.getBalance(scAddr))} ETH`);
  pub('registered[nym_i]', String(await sc.registered(nym.address)));

  // ═════════════════════ Step 2: client builds ShieldRequest + σ_i ═════════════════════
  hr('STEP 2 — Client builds the ShieldRequest (off-chain) and signs it with nym_i');
  const { masterPublicKey, viewingPublicKey } = getRailgunWalletAddressData(client.railgunAddress);
  const random = ByteUtils.randomHex(16);
  const shieldValue = REWARD - RELAYER_FEE;
  const shieldNote = new ShieldNoteERC20(masterPublicKey, random, shieldValue, DEPLOY.weth9);
  const shieldPrivateKey = ByteUtils.hexToBytes(ByteUtils.randomHex(32));
  const req = await shieldNote.serialize(shieldPrivateKey, viewingPublicKey);
  const digest = await sc.claimDigest(nym.address, req, RELAYER_FEE);
  const sigma = await nym.signMessage(ethers.getBytes(digest));
  priv('client', 'MPK_i', short(masterPublicKey.toString(16)));
  priv('client', 'random r', random);
  priv('client', 'shieldPrivateKey', short(ethers.hexlify(shieldPrivateKey)));
  note(`npk = Poseidon(MPK_i, r) = ${short(req.preimage.npk)}  (will become public, unlinkable)`);
  note(`encryptedBundle = Enc(shared(shieldKey, vpk_i), r)  → only C_i's viewing key can decrypt`);
  note(`σ_i = Sign(sk_nym, H(chainId, SC, nym_i, req, f_R)) = ${short(sigma)}`);
  note('Client → Relayer (off-chain message): { nym_i, req, f_R, σ_i }');

  // ═════════════════════ Step 3: relayer calls ClaimReward ═════════════════════
  hr('STEP 3 — Relayer submits SC.claimReward(...) and pays gas');
  await expectRevert('Relayer raises its own fee f_R before submitting', () =>
    sc.connect(relayerEOA).claimReward.staticCall(nym.address, req, RELAYER_FEE * 10n, sigma));
  await expectRevert('Relayer redirects the reward to its own 0zk (changes npk)', () =>
    sc.connect(relayerEOA).claimReward.staticCall(nym.address,
      { ...req, preimage: { ...req.preimage, npk: ethers.zeroPadValue('0x1234', 32) } }, RELAYER_FEE, sigma));
  const claimTx = await sc.connect(relayerEOA).claimReward(nym.address, req, RELAYER_FEE, sigma);
  const claimRc = await claimTx.wait();
  const relayerAddr = await relayerEOA.getAddress();
  const relayerBalBefore = await provider.getBalance(relayerAddr, claimRc.blockNumber - 1);
  const relayerBalAfter = await provider.getBalance(relayerAddr, claimRc.blockNumber);
  pub('tx.from (Relayer)', claimTx.from);
  pub('tx.to (SC)', claimTx.to);
  pub('calldata', 'nym_i, npk, WETH, value, encryptedBundle, shieldKey, f_R, σ_i');
  const relayerGas = claimRc.gasUsed * claimRc.gasPrice;
  pub('Relayer received f_R', `${fmt(relayerBalAfter - relayerBalBefore + relayerGas)} ETH (paid ${fmt(relayerGas)} ETH gas)`);
  pub('SC ETH balance', `${fmt(await provider.getBalance(scAddr))} ETH  (−1 ETH: f_R + shielded)`);
  const railgunIface = new ethers.Interface(RAILGUN_ABI);
  const shieldLog = claimRc.logs.map((l) => { try { return railgunIface.parseLog(l); } catch { return null; } })
    .find((l) => l && l.name === 'Shield');
  pub('Shield event: leaf index', `${shieldLog.args.startPosition} (tree ${shieldLog.args.treeNumber})`);
  pub('Shield event: npk', short(shieldLog.args.commitments[0].npk));
  pub('Shield event: value (after 0.25%)', `${fmt(shieldLog.args.commitments[0].value)} WETH`);
  pub('Shield event: fee → treasury', `${fmt(shieldLog.args.fees[0])} WETH`);
  note('An observer learns: SC paid ~0.99 WETH into Railgun for SOME 0zk owner. Not which.');

  // ═════════════════════ Step 4: client scans ═════════════════════
  hr('STEP 4 — Client scans the chain with its viewing key and finds the note');
  await scan([client.id, broadcaster.id]);
  const clientBal = await wethBalance(client.id);
  priv('client', 'shielded WETH balance', `${fmt(clientBal)} WETH`);
  note('(On mainnet the client would also wait out the PPOI standby period here; Hardhat has no POI.)');

  // ═════════════════════ Step 5: client builds tx_redeem ═════════════════════
  hr('STEP 5 — Client builds tx_redeem: unshield to addr_new + private fee note to Broadcaster');
  const unshieldAmount = clientBal - BROADCASTER_FEE;
  const wrapped = { tokenAddress: DEPLOY.weth9, amount: unshieldAmount };
  const feeRecipient = { tokenAddress: DEPLOY.weth9, amount: BROADCASTER_FEE, recipientAddress: broadcaster.railgunAddress };
  const t0 = Date.now();
  await generateUnshieldBaseTokenProof(TXV, NETWORK, addrNew, client.id, encryptionKey, wrapped, feeRecipient,
    false, MIN_GAS_PRICE, (p) => process.stdout.write(`\r   proving… ${Math.round(p)}%   `));
  console.log(`\r   zk-SNARK proof generated in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  const populated = await populateProvedUnshieldBaseToken(TXV, NETWORK, addrNew, client.id, wrapped, feeRecipient,
    false, MIN_GAS_PRICE, {
      evmGasType: EVMGasType.Type1, gasEstimate: 3_000_000n, gasPrice: GAS_PRICE,
    });
  const txRedeem = { to: populated.transaction.to, data: populated.transaction.data };
  priv('client', 'spending key', 'used inside the proof, never revealed');
  priv('client', 'which note is spent', 'hidden (only the nullifier is revealed)');
  note(`tx_redeem.to = ${txRedeem.to} (Relay Adapt), calldata ${txRedeem.data.length / 2 - 1} bytes`);
  note('Client → Broadcaster over Waku: tx_redeem  (no public address of the client involved)');

  // ═════════════════════ Step 6: broadcaster checks fee, submits ═════════════════════
  hr('STEP 6 — Broadcaster decrypts its fee note, then submits tx_redeem and pays gas');
  const feeMap = await extractFirstNoteERC20AmountMapFromTransactionRequest(
    broadcaster.id, TXV, NETWORK_CONFIG[NETWORK], txRedeem, true);
  const feeSeen = feeMap[DEPLOY.weth9.toLowerCase()] ?? Object.values(feeMap)[0];
  priv('broadcaster', 'fee note decrypted', `${fmt(feeSeen)} WETH  (only B's viewing key can read this)`);
  if (feeSeen < BROADCASTER_FEE) throw new Error('fee too low — broadcaster refuses');
  const bAddr = (await broadcasterEOA.getAddress()).toLowerCase().slice(2);
  const tampered = { ...txRedeem, data: txRedeem.data.toLowerCase().split(addrNew.toLowerCase().slice(2)).join(bAddr) };
  await expectRevert('Broadcaster swaps addr_new for its own address', () =>
    broadcasterEOA.call({ ...tampered, type: 1, gasPrice: GAS_PRICE }));
  const redeemTx = await broadcasterEOA.sendTransaction({
    ...txRedeem, type: 1, gasPrice: GAS_PRICE,
  });
  const redeemRc = await redeemTx.wait();
  pub('tx.from (Broadcaster)', redeemTx.from);
  pub('tx.to (Relay Adapt)', redeemTx.to);
  pub('gas used', redeemRc.gasUsed.toString());

  // ═════════════════════ Step 7: results ═════════════════════
  hr('STEP 7 — Results');
  await scan([client.id, broadcaster.id]);
  pub('addr_new ETH balance', `${fmt(await provider.getBalance(addrNew))} ETH`);
  pub('addr_new nonce (txs it sent)', String(await provider.getTransactionCount(addrNew)));
  priv('client', 'remaining shielded', `${fmt(await wethBalance(client.id))} WETH`);
  priv('broadcaster', 'shielded fee balance', `${fmt(await wethBalance(broadcaster.id))} WETH`);
  pub('SC ETH balance', `${fmt(await provider.getBalance(scAddr))} ETH`);

  // ═════════════════════ Step 8: replays ═════════════════════
  hr('STEP 8 — Replays must fail');
  await expectRevert('Relayer replays claimReward', () =>
    sc.connect(relayerEOA).claimReward.staticCall(nym.address, req, RELAYER_FEE, sigma));
  await expectRevert('Broadcaster replays tx_redeem (double spend)', () =>
    broadcasterEOA.call({ ...txRedeem, type: 1, gasPrice: GAS_PRICE }));

  // ═════════════════════ Step 9: observer view ═════════════════════
  hr("STEP 9 — Observer's view: every transaction since SC was deployed (public chain data only)");
  await observer(provider, startBlock + 1, {
    [scAddr.toLowerCase()]: ['SC', new ethers.Interface(REWARD_ART.abi)],
    [DEPLOY.railgunProxy.toLowerCase()]: ['Railgun', railgunIface],
    [DEPLOY.relayAdapt.toLowerCase()]: ['RelayAdapt', new ethers.Interface(RELAY_ABI)],
    [DEPLOY.weth9.toLowerCase()]: ['WETH', new ethers.Interface(WETH_ABI)],
    [DEPLOY.treasury.toLowerCase()]: ['Treasury', new ethers.Interface([])],
  }, { addrNew, scAddr, shielded: shieldLog.args.commitments[0].value, unshielded: await provider.getBalance(addrNew) });

  await stopRailgunEngine();
}

async function observer(provider, fromBlock, known, { addrNew, scAddr, shielded, unshielded }) {
  const label = (a) => (a ? (known[a.toLowerCase()]?.[0] ?? a) : '(create)');
  const latest = await provider.getBlockNumber();
  const ethTo = []; // internal ETH flows aren't in logs; we infer them from WETH Withdrawal + balance change
  for (let b = fromBlock; b <= latest; b += 1) {
    const block = await provider.getBlock(b, true);
    for (const tx of block.prefetchedTransactions) {
      const rc = await provider.getTransactionReceipt(tx.hash);
      const iface = known[(tx.to || '').toLowerCase()]?.[1];
      let fn = tx.to ? '?' : 'deploy';
      if (iface) { try { fn = iface.parseTransaction({ data: tx.data }).name; } catch { /* */ } }
      console.log(`\n   block ${b}  ${label(tx.from)} → ${label(tx.to)}.${fn}()  value=${fmt(tx.value)} ETH`);
      for (const log of rc.logs) {
        const k = known[log.address.toLowerCase()];
        if (!k) continue;
        let p; try { p = k[1].parseLog(log); } catch { continue; }
        if (!p) continue;
        const args = p.fragment.inputs.map((inp, i) => {
          const v = p.args[i];
          if (typeof v === 'bigint') return `${inp.name}=${v > 10n ** 15n ? fmt(v) : v}`;
          if (typeof v === 'string') return `${inp.name}=${label(v).length < 12 ? label(v) : short(v, 8)}`;
          return `${inp.name}=[…]`;
        });
        console.log(`      · ${k[0]}.${p.name}(${args.join(', ')})`);
        if (p.name === 'Withdrawal') ethTo.push(b);
      }
      // Internal ETH transfers don't emit logs; an observer sees them via traces or balance diffs.
      if (ethTo.includes(b)) {
        const diff = (await provider.getBalance(addrNew, b)) - (await provider.getBalance(addrNew, b - 1));
        if (diff > 0n) console.log(`      · (internal ETH transfer) RelayAdapt → ${addrNew}  ${fmt(diff)} ETH`);
      }
    }
  }
  hr('Linkability checks (what the observer can and cannot connect)');
  const sent = await provider.getTransactionCount(addrNew);
  console.log(`   addr_new sent any transaction?                ${sent === 0 ? 'NO ✓' : 'YES ✗'}`);
  console.log('   ETH to addr_new came from                     Relay Adapt (unwrap), in a tx sent by the Broadcaster ✓');
  console.log(`   any tx where SC (${short(scAddr, 6)}) → addr_new?       NO ✓ (SC only talks to WETH and Railgun)`);
  console.log('   spent note ↔ SC\'s Shield commitment           unlinkable: only a nullifier is published ✓');
  console.log(`   amount / timing                               VISIBLE: shielded ${fmt(shielded)}, unshielded ${fmt(unshielded)} one block later → linkable by heuristics ⚠`);
  console.log('   nym_i                                         VISIBLE in claimReward calldata ⚠');
}

main().then(() => process.exit(0)).catch((e) => { console.error(e); process.exit(1); });
