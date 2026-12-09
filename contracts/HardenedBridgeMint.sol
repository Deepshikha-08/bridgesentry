// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {MessageHashUtils} from "@openzeppelin/contracts/utils/cryptography/MessageHashUtils.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {IWrappedToken} from "./BridgeMint.sol";

/// @title HardenedBridgeMint (the "after" version)
/// @notice Chain B side of the lock-and-mint bridge with three layered defenses:
///   D1. M-of-N multi-signature validation  -> one (or M-1) leaked relayer keys are useless
///   D2. Nonce (depositId) replay protection -> each Chain A deposit can be minted at most once,
///       plus full domain binding (source chain, source bridge, dest chain, dest contract)
///   D3. Rate limit + circuit breaker        -> even if M keys leak, loss per window is bounded;
///       any over-limit mint auto-pauses the bridge and is quarantined for human review
contract HardenedBridgeMint is Ownable {
    // ----------------------------------------------------------------- types
    struct HeldMint {
        address to;
        uint256 amount;
    }

    // ---------------------------------------------------------------- config
    IWrappedToken public immutable wrapped;
    uint256 public immutable sourceChainId;
    address public immutable sourceBridge;
    uint256 public immutable threshold; // M
    uint256 public immutable maxPerTx; // single mint cap
    uint256 public immutable windowLimit; // max total minted per window
    uint256 public immutable windowDuration; // seconds

    mapping(address => bool) public isRelayer;
    address[] private _relayers; // N

    address public guardian; // may pause (fast), only owner may unpause (slow)

    // ----------------------------------------------------------------- state
    mapping(uint256 => bool) public processed; // D2: depositId => consumed
    mapping(uint256 => HeldMint) public held; // D3: quarantined mints
    bool public paused;
    uint256 public windowStart;
    uint256 public mintedInWindow;

    // ---------------------------------------------------------------- events
    event Minted(address indexed to, uint256 amount, uint256 indexed depositId);
    event CircuitBreakerTripped(uint256 indexed depositId, address indexed to, uint256 amount, uint256 mintedInWindow);
    event HeldReleased(uint256 indexed depositId, address indexed to, uint256 amount);
    event HeldRejected(uint256 indexed depositId);
    event Paused(address indexed by);
    event Unpaused(address indexed by);
    event GuardianChanged(address indexed guardian);

    // ---------------------------------------------------------------- errors
    error BridgePaused();
    error AlreadyProcessed(uint256 depositId);
    error InsufficientSignatures(uint256 provided, uint256 required);
    error NotRelayer(address signer);
    error SignersNotSortedOrDuplicate(address signer);
    error NotGuardianOrOwner();
    error NothingHeld(uint256 depositId);
    error InvalidConfig();

    constructor(
        address wrappedAddress,
        uint256 sourceChainId_,
        address sourceBridge_,
        address[] memory relayers_,
        uint256 threshold_,
        uint256 maxPerTx_,
        uint256 windowLimit_,
        uint256 windowDuration_,
        address guardian_
    ) Ownable(msg.sender) {
        if (
            wrappedAddress == address(0) ||
            sourceBridge_ == address(0) ||
            threshold_ == 0 ||
            threshold_ > relayers_.length ||
            maxPerTx_ == 0 ||
            maxPerTx_ > windowLimit_ ||
            windowDuration_ == 0
        ) revert InvalidConfig();

        for (uint256 i = 0; i < relayers_.length; i++) {
            address r = relayers_[i];
            if (r == address(0) || isRelayer[r]) revert InvalidConfig();
            isRelayer[r] = true;
            _relayers.push(r);
        }

        wrapped = IWrappedToken(wrappedAddress);
        sourceChainId = sourceChainId_;
        sourceBridge = sourceBridge_;
        threshold = threshold_;
        maxPerTx = maxPerTx_;
        windowLimit = windowLimit_;
        windowDuration = windowDuration_;
        guardian = guardian_;
        windowStart = block.timestamp;
    }

    // ================================================================ views
    function relayers() external view returns (address[] memory) {
        return _relayers;
    }

    /// @notice The exact message every relayer must sign for a deposit.
    /// @dev abi.encode (not encodePacked) avoids ambiguous concatenation; the tag + 4 domain
    ///      fields make a signature useless on any other chain, bridge or contract.
    function messageHash(address to, uint256 amount, uint256 depositId) public view returns (bytes32) {
        return keccak256(
            abi.encode(
                keccak256("BridgeSentry.Mint.v1"),
                sourceChainId,
                sourceBridge,
                block.chainid,
                address(this),
                to,
                amount,
                depositId
            )
        );
    }

    /// @notice How much can still be minted in the current window before the breaker trips.
    function remainingInWindow() public view returns (uint256) {
        if (block.timestamp >= windowStart + windowDuration) return windowLimit;
        return windowLimit - mintedInWindow;
    }

    // ============================================================ core path
    /// @param signatures relayer signatures, ordered by strictly ascending signer address
    /// @return minted true if tokens were minted, false if the mint was quarantined
    function mintWithSignatures(
        address to,
        uint256 amount,
        uint256 depositId,
        bytes[] calldata signatures
    ) external returns (bool minted) {
        if (paused) revert BridgePaused();
        if (processed[depositId]) revert AlreadyProcessed(depositId); // D2
        _verifySignatures(messageHash(to, amount, depositId), signatures); // D1

        processed[depositId] = true; // consume nonce before any external call (CEI)

        // D3: fixed-window rate limit (counter resets when the window expires)
        if (block.timestamp >= windowStart + windowDuration) {
            windowStart = block.timestamp;
            mintedInWindow = 0;
        }
        if (amount > maxPerTx || mintedInWindow + amount > windowLimit) {
            // Do NOT revert: a revert would undo the pause. Quarantine and trip instead.
            held[depositId] = HeldMint(to, amount);
            paused = true;
            emit CircuitBreakerTripped(depositId, to, amount, mintedInWindow);
            emit Paused(address(this));
            return false;
        }
        mintedInWindow += amount;

        emit Minted(to, amount, depositId);
        wrapped.mint(to, amount);
        return true;
    }

    function _verifySignatures(bytes32 hash, bytes[] calldata signatures) internal view {
        if (signatures.length < threshold) revert InsufficientSignatures(signatures.length, threshold);
        bytes32 ethHash = MessageHashUtils.toEthSignedMessageHash(hash);

        address last = address(0);
        for (uint256 i = 0; i < signatures.length; i++) {
            // ECDSA.recover reverts on malformed / high-s (malleable) signatures
            address signer = ECDSA.recover(ethHash, signatures[i]);
            if (!isRelayer[signer]) revert NotRelayer(signer);
            if (signer <= last) revert SignersNotSortedOrDuplicate(signer); // no double counting
            last = signer;
        }
    }

    // ======================================================== emergency ops
    function pause() external {
        if (msg.sender != guardian && msg.sender != owner()) revert NotGuardianOrOwner();
        paused = true;
        emit Paused(msg.sender);
    }

    function unpause() external onlyOwner {
        paused = false;
        emit Unpaused(msg.sender);
    }

    function setGuardian(address guardian_) external onlyOwner {
        guardian = guardian_;
        emit GuardianChanged(guardian_);
    }

    /// @notice After off-chain review proves a quarantined mint matches a real Chain A deposit.
    function releaseHeld(uint256 depositId) external onlyOwner {
        HeldMint memory h = held[depositId];
        if (h.to == address(0)) revert NothingHeld(depositId);
        delete held[depositId];
        emit HeldReleased(depositId, h.to, h.amount);
        wrapped.mint(h.to, h.amount);
    }

    /// @notice Discard a quarantined forged mint. depositId stays consumed forever.
    function rejectHeld(uint256 depositId) external onlyOwner {
        if (held[depositId].to == address(0)) revert NothingHeld(depositId);
        delete held[depositId];
        emit HeldRejected(depositId);
    }
}

