/* eslint-disable no-console */
// Railgun's `deploy:test` loads verifying keys from its *test* circuit artifacts, but the wallet SDK
// proves with the *production* circuits. This script installs the production verifying keys
// (downloaded and hash-checked by the SDK's own artifact helpers) through Railgun's governance
// path: deployer → Delegator.callContract → RailgunSmartWallet.setVerificationKey.

const path = require('path');
const { ethers } = require('ethers');
const W = (p) => require(path.join(__dirname, 'node_modules/@railgun-community/wallet/dist/services/artifacts', p));
const { getArtifactUrl, getArtifactVariantString } = W('artifact-util.js');
const { validateArtifactDownload } = W('artifact-hash.js');

const DEPLOY = require('./railgun-deploy.json');
const ART = (p) => require(path.join(__dirname, 'railgun-contract/artifacts/contracts', p));
const RAILGUN_ABI = ART('logic/RailgunSmartWallet.sol/RailgunSmartWallet.json').abi;
const DELEGATOR_ABI = ART('governance/Delegator.sol/Delegator.json').abi;

const CIRCUITS = [[1, 1], [1, 2], [1, 3], [2, 1], [2, 2], [2, 3]]; // [nullifiers, commitments]

// Same conversion as Railgun's helpers/logic/artifacts.ts formatVKey()
const g2 = (p) => ({ x: [BigInt(p[0][1]), BigInt(p[0][0])], y: [BigInt(p[1][1]), BigInt(p[1][0])] });
const formatVKey = (vk) => ({
  artifactsIPFSHash: 'production',
  alpha1: { x: BigInt(vk.vk_alpha_1[0]), y: BigInt(vk.vk_alpha_1[1]) },
  beta2: g2(vk.vk_beta_2), gamma2: g2(vk.vk_gamma_2), delta2: g2(vk.vk_delta_2),
  ic: vk.IC.map((p) => ({ x: BigInt(p[0]), y: BigInt(p[1]) })),
});

async function main() {
  const provider = new ethers.JsonRpcProvider('http://127.0.0.1:8545');
  const deployer = await provider.getSigner(0);
  const railgun = new ethers.Interface(RAILGUN_ABI);
  const delegator = new ethers.Contract(DEPLOY.delegator, DELEGATOR_ABI, deployer);

  for (const [n, c] of CIRCUITS) {
    const variant = getArtifactVariantString(n, c);
    const url = getArtifactUrl('vkey', variant);
    const body = await (await fetch(url)).text();
    if (!(await validateArtifactDownload(body, 'vkey', variant))) throw new Error(`hash mismatch for ${variant}`);
    const data = railgun.encodeFunctionData('setVerificationKey', [n, c, formatVKey(JSON.parse(body))]);
    // Explicit gas: callContract swallows inner failures, so estimateGas can under-provision the inner call.
    const [ok] = await delegator.callContract.staticCall(DEPLOY.railgunProxy, data, 0, { gasLimit: 5_000_000 });
    if (!ok) throw new Error(`setVerificationKey(${variant}) failed`);
    await (await delegator.callContract(DEPLOY.railgunProxy, data, 0, { gasLimit: 5_000_000 })).wait();
    console.log(`installed production vkey ${variant}`);
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
