// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.7;
pragma abicoder v2;

import { ECDSA } from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import { ShieldRequest, TokenType } from "../logic/Globals.sol";

interface IWETH9 {
  function deposit() external payable;
  function approve(address spender, uint256 amount) external returns (bool);
}

interface IRailgunSmartWallet {
  function shield(ShieldRequest[] calldata _shieldRequests) external;
}

/**
 * @title RewardContract (SC)
 * @notice Demo task contract. Holds the task's reward pool in ETH and lets a
 * registered pseudonym nym_i claim a fixed reward privately: the reward is
 * wrapped to WETH and shielded straight into the client's Railgun 0zk address.
 * The transaction is submitted by a Relayer, who is paid relayerFee in ETH.
 */
contract RewardContract {
  address public immutable owner;
  IRailgunSmartWallet public immutable railgun;
  IWETH9 public immutable weth;
  uint256 public immutable reward;

  mapping(address => bool) public registered; // valid credentials (nym_i)
  mapping(address => bool) public claimed;    // bal[nym_i] == 0 after claim

  event Registered(address indexed nym);
  event RewardClaimed(address indexed nym, address indexed relayer, uint256 relayerFee, uint256 shielded);

  constructor(IRailgunSmartWallet _railgun, IWETH9 _weth, uint256 _reward) payable {
    owner = msg.sender;
    railgun = _railgun;
    weth = _weth;
    reward = _reward;
  }

  function register(address nym) external {
    require(msg.sender == owner, "SC: only owner");
    registered[nym] = true;
    emit Registered(nym);
  }

  /// @notice The digest nym_i signs: binds the shield request and the relayer fee.
  function claimDigest(
    address nym,
    ShieldRequest calldata req,
    uint256 relayerFee
  ) public view returns (bytes32) {
    return keccak256(abi.encode(block.chainid, address(this), nym, req, relayerFee));
  }

  /**
   * @param nym        pseudonym of the client (an Ethereum public key/address)
   * @param req        Railgun ShieldRequest built by the client off-chain (npk + encrypted random)
   * @param relayerFee ETH paid to msg.sender (the Relayer) out of the reward
   * @param sig        sigma_i = Sign(sk_nym, claimDigest(...))
   */
  function claimReward(
    address nym,
    ShieldRequest calldata req,
    uint256 relayerFee,
    bytes calldata sig
  ) external {
    require(registered[nym], "SC: nym not registered");
    require(!claimed[nym], "SC: already claimed");
    require(relayerFee < reward, "SC: fee too high");

    bytes32 digest = ECDSA.toEthSignedMessageHash(claimDigest(nym, req, relayerFee));
    require(ECDSA.recover(digest, sig) == nym, "SC: bad signature");

    uint256 amount = reward - relayerFee;
    require(req.preimage.token.tokenType == TokenType.ERC20, "SC: not ERC20");
    require(req.preimage.token.tokenAddress == address(weth), "SC: token must be WETH");
    require(req.preimage.value == amount, "SC: wrong shield value");

    claimed[nym] = true; // effects before interactions

    // 1. pay the relayer
    (bool ok, ) = payable(msg.sender).call{ value: relayerFee }("");
    require(ok, "SC: relayer payment failed");

    // 2. wrap ETH -> WETH and let Railgun pull it
    weth.deposit{ value: amount }();
    weth.approve(address(railgun), amount);

    // 3. shield into the client's 0zk address
    ShieldRequest[] memory reqs = new ShieldRequest[](1);
    reqs[0] = req;
    railgun.shield(reqs);

    emit RewardClaimed(nym, msg.sender, relayerFee, amount);
  }

  receive() external payable {}
}
