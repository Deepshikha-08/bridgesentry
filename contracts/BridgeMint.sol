// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import "@openzeppelin/contracts/utils/cryptography/MessageHashUtils.sol";

interface IWrappedToken {
    function mint(address to, uint256 amount) external;
}

/// @title BridgeMint (NAIVE — the "before" baseline)
/// @notice Chain B side of the lock-and-mint bridge. DELIBERATELY INSECURE.
/// @dev Known weaknesses, kept on purpose so Phase 3 attacks succeed:
///   1. Single relayer      -> one leaked key = unlimited minting (forged-message attack)
///   2. No nonce / depositId -> the same signature can be submitted forever (replay attack)
///   3. No domain binding   -> signature is not tied to chainId or this contract address,
///                             so it is also valid on any other deployment using the same relayer
///   4. No limits / pause   -> nothing bounds the damage once 1-3 are exploited
///   Compare with HardenedBridgeMint.sol.
contract BridgeMint {
    IWrappedToken public immutable wrapped;
    address public immutable relayer;

    event Minted(address indexed to, uint256 amount);

    constructor(address wrappedAddress, address relayerAddress) {
        wrapped = IWrappedToken(wrappedAddress);
        relayer = relayerAddress;
    }

    function mintWithSignature(
        address to,
        uint256 amount,
        bytes calldata signature
    ) external {
        bytes32 messageHash = keccak256(abi.encodePacked(to, amount));
        bytes32 ethHash = MessageHashUtils.toEthSignedMessageHash(messageHash);
        address signer = ECDSA.recover(ethHash, signature);
        require(signer == relayer, "Invalid relayer signature");

        wrapped.mint(to, amount);
        emit Minted(to, amount);
    }
}
