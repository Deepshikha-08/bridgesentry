// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import "@openzeppelin/contracts/utils/cryptography/MessageHashUtils.sol";
import {IWrappedToken} from "./BridgeMint.sol";

/// @title NonceBridgeMint (intermediate step — "Phase 4, defense #1 only")
/// @notice Single relayer + nonce (depositId) replay protection + domain binding.
/// @dev Used only for the ablation / gas-cost study in scripts/evaluate.ts, so the cost of
///      replay protection can be measured separately from multi-sig and rate limiting.
///      It still dies to a single leaked relayer key (forged-message attack).
contract NonceBridgeMint {
    IWrappedToken public immutable wrapped;
    address public immutable relayer;
    mapping(uint256 => bool) public processed;

    event Minted(address indexed to, uint256 amount, uint256 depositId);

    constructor(address wrappedAddress, address relayerAddress) {
        wrapped = IWrappedToken(wrappedAddress);
        relayer = relayerAddress;
    }

    function mintWithSignature(
        address to,
        uint256 amount,
        uint256 depositId,
        bytes calldata signature
    ) external {
        require(!processed[depositId], "Already processed");

        bytes32 messageHash = keccak256(
            abi.encodePacked(block.chainid, address(this), to, amount, depositId)
        );
        bytes32 ethHash = MessageHashUtils.toEthSignedMessageHash(messageHash);
        address signer = ECDSA.recover(ethHash, signature);
        require(signer == relayer, "Invalid relayer signature");

        processed[depositId] = true;
        wrapped.mint(to, amount);
        emit Minted(to, amount, depositId);
    }
}

