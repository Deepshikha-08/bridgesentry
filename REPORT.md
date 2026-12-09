# Bridge Sentry: Cross-Chain Vulnerability Analysis & Defensive Engineering
**Final Project Report & Technical Evaluation**

---

## Executive Summary

Cross-chain bridges represent one of the most high-value targets in decentralized finance, accounting for over \$2.8 billion in cumulative exploit losses (e.g., Ronin Network, Nomad Bridge, Wormhole). This project, **Bridge Sentry**, implements a complete empirical study of cross-chain vulnerability dynamics and defense engineering. 

We construct:
1. A **dual-chain local environment** (Chain A at chainId 31337, Chain B at chainId 31338) running a token lock-and-mint bridge.
2. A **deliberately naive baseline bridge** featuring common structural vulnerabilities: single relayer authority, omission of transaction nonces/deposit identifiers, and absence of cryptographic domain binding.
3. An **attack simulation suite** demonstrating catastrophic exploits: 
   - Signature replay attacks creating unbacked tokens from thin air.
   - Forged-message attacks leveraging a single compromised relayer key.
4. A **hardened smart contract bridge (`HardenedBridgeMint`)** implementing defense-in-depth:
   - $M$-of-$N$ multi-signature threshold validation with strict address-sorted deduplication.
   - Sequential deposit nonce verification and EIP-712-style full domain binding.
   - Fixed-window (hourly) rate limiting and an automated self-quarantining circuit breaker.
5. An **empirical evaluation** measuring attack mitigation efficacy, exact gas overheads per defense layer, and a Slither static analysis audit.
---

## Syllabus Mapping & Course Units

| Course Unit | Academic Focus | Bridge Sentry Implementation & Artifacts |
|---|---|---|
| **Unit 1: Cross-Chain Communication & Token Locking** | Lock-and-mint mechanics, state event synchronization, off-chain relaying. | `BridgeLock.sol` on Chain A, `WrappedToken.sol` on Chain B, and `scripts/relayer.ts` daemon. |
| **Unit 2: Threat Modeling & The Relayer Bottleneck** | Centralized relayer risk, message interception, mempool surveillance. | Analysis of single-point-of-failure relayers; signature capture in `scripts/attack-replay.ts`. |
| **Unit 3: Cryptographic Replay & Forgery Exploits** | ECDSA signature verification pitfalls, malleability, missing replay protection. | Attack scripts exploiting naive contracts (`attack-replay.ts`, `attack-forge.ts`), generating unbacked supply. |
| **Unit 4: Multi-Signature Consensus & Domain Separation** | $M$-of-$N$ threshold schemes, sorted signer arrays, chain-specific domain tags. | `HardenedBridgeMint.sol` multi-sig verification, `messageHash()` domain separation. |
| **Unit 5: Economic Defense, Circuit Breakers & Static Analysis** | Rate limiting, quarantine queues, emergency pause mechanisms, automated vulnerability detection. | Circuit breaker logic in `HardenedBridgeMint.sol`, `admin.ts` operator workflow, and Slither audit (`run-slither.sh`). |

---

## 1. System Architecture: Lock-and-Mint Model

The lock-and-mint bridge model allows users to transfer token purchasing power from a source blockchain (Chain A) to a target blockchain (Chain B) without burning native tokens on the source:

```
[User on Chain A]
       │
       ▼ (1) deposit(amount)
┌──────────────┐
│  BridgeLock  │ ──> Emits Deposit(depositId, sender, amount)
│  (Chain A)   │
└──────────────┘
       ▲
       │ (2) Listens to Chain A logs
┌──────────────┐
│Relayer Daemon│ ──> (3) Signs proof of deposit off-chain
└──────────────┘
       │
       ▼ (4) mintWithSignatures(to, amount, depositId, sigs)
┌────────────────────┐
│ HardenedBridgeMint │
│     (Chain B)      │
└────────────────────┘
       │
       ▼ (5) mint(to, amount)
┌────────────────────┐
│    WrappedToken    │ ──> User receives wTOK on Chain B
└────────────────────┘
```

### Why the Relayer is the Trust Bottleneck
Blockchains are self-contained state machines unable to query external networks natively. As a result:
- Chain B cannot independently inspect Chain A's storage to confirm a deposit occurred.
- The destination chain relies entirely on cryptographic assertions provided by an off-chain actor (the **relayer**).
- If the verification logic on Chain B is flawed, or if the relayer's signing key is compromised, the bridge's solvency guarantee collapses.

---

## 2. Vulnerability Analysis & Attack Simulation (The "Before" Baseline)

### Weakness 1: Missing Nonces & Replay Attacks
In `BridgeMint.sol`, the naive contract accepts signatures verified against `keccak256(abi.encodePacked(to, amount))`:
```solidity
// Naive BridgeMint
function mintWithSignature(address to, uint256 amount, bytes calldata signature) external {
    bytes32 messageHash = keccak256(abi.encodePacked(to, amount));
    bytes32 ethHash = MessageHashUtils.toEthSignedMessageHash(messageHash);
    address signer = ECDSA.recover(ethHash, signature);
    require(signer == relayer, "Invalid relayer signature");

    wrapped.mint(to, amount);
    emit Minted(to, amount);
}
```
**The Flaw**: The contract maintains no state recording whether a specific signature has already been processed. Furthermore, transaction data published on Chain B is public.
**The Exploit (`attack-replay.ts`)**:
1. An honest user locks 10 TOK on Chain A; the relayer mints 10 wTOK on Chain B.
2. The attacker monitors Chain B, copies the `(to, amount, signature)` arguments, and resubmits the transaction 3 times.
3. Chain B accepts each replay, minting 30 additional wTOK.
4. **Baseline Damage**: 40.0 wTOK circulating against 10.0 TOK locked (30.0 unbacked wTOK; 300% inflation).

### Weakness 2: Single Relayer & Key Compromise (Forged Messages)
**The Flaw**: Authority rests entirely in a single private key.
**The Exploit (`attack-forge.ts`)**:
1. An attacker gains access to the single relayer's private key.
2. The attacker signs an arbitrary tuple `(attackerAddress, 1_000_000)`. No deposit exists on Chain A.
3. The naive contract verifies the signature and mints 1,000,000 wTOK.
4. **Baseline Damage**: Attacker extracts 1,000,000 unbacked wTOK, causing immediate insolvency.

---

## 3. Defense Engineering & Smart Contract Hardening (The "After" Version)

`HardenedBridgeMint.sol` implements three complementary defense layers:

### Defense 1: $M$-of-$N$ Multi-Signature Validation (`_verifySignatures`)
- Requires signatures from at least $M$ unique, authorized relayers (configured to 2-of-3 in our setup).
- **Strict Ordering & Deduplication**: To prevent an attacker from passing the same valid signature twice to fulfill the threshold, the contract requires signers to appear in strictly ascending address order:
  ```solidity
  address last = address(0);
  for (uint256 i = 0; i < signatures.length; i++) {
      address signer = ECDSA.recover(ethHash, signatures[i]);
      if (!isRelayer[signer]) revert NotRelayer(signer);
      if (signer <= last) revert SignersNotSortedOrDuplicate(signer);
      last = signer;
  }
  ```
- **Result**: Compromising 1 relayer key yields zero exploitable authority.

### Defense 2: Sequential Nonces & Full Domain Separation (`messageHash`)
- Each deposit on Chain A is assigned a monotonic `depositId`.
- The digest binds source and destination contexts using structured hashing:
  ```solidity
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
  ```
- Chain B tracks `mapping(uint256 => bool) public processed;` and rejects any duplicate `depositId`.
- **Result**: Replays of the same transaction fail with `AlreadyProcessed(depositId)`. Altering the `depositId` invalidates the relayer signatures.

### Defense 3: Rate Limiting & Automated Circuit Breaker
- Even if an adversary compromises $M$ relayer keys (breaking the multi-sig), losses must not be unbounded.
- **Rules**:
  - `maxPerTx`: Caps individual mint transactions (e.g., 100 wTOK).
  - `windowLimit`: Caps aggregate mint volume per fixed window that resets every period (e.g., 250 wTOK per 3600 seconds).
- **Quarantine on Violation**: Rather than reverting (which would discard state changes), an over-limit transaction:
  1. Quarantines the request into `held[depositId]`.
  2. Sets `paused = true`.
  3. Emits `CircuitBreakerTripped`.
- **Operator Governance (`admin.ts`)**:
  - A designated `guardian` can pause immediately.
  - The `owner` can inspect quarantined mints, `rejectHeld()` forged deposits, and `unpause()`.

---

## 4. Empirical Evaluation & Gas Overhead

The evaluation suite (`npm run evaluate`) executes the full matrix of attacks and benchmarks gas consumption across both architectures:

### Attack Outcome Comparison Table

| # | Attack Scenario | Naive Bridge (Before) | Hardened Bridge (After) | Status |
|---|---|---|---|---|
| **1** | **Signature Replay ($\times 3$)** | **SUCCESS** — 3/3 accepted, 30.0 wTOK unbacked | **BLOCKED** — 0/3 accepted, `AlreadyProcessed(0)` | Mitigated by D2 |
| **2** | **Forged message, non-relayer key** | BLOCKED — `Invalid relayer signature` | **BLOCKED** — `NotRelayer(...)` | Secure |
| **3** | **1 stolen relayer key (1,000,000 wTOK)** | **SUCCESS** — 1,000,000 wTOK minted unbacked | **BLOCKED** — `InsufficientSignatures(1, 2)` | Mitigated by D1 |
| **4** | **1 stolen key duplicated ($\times 2$)** | n/a (single key already suffices) | **BLOCKED** — `SignersNotSortedOrDuplicate` | Mitigated by D1 |
| **5** | **$M$-of-$N$ threshold compromised** | **SUCCESS** — Unlimited loss | **CONTAINED** — Salami capped at 240 wTOK; greedy mint tripped circuit breaker (`paused=true`); loss strictly $\le$ window limit | Mitigated by D3 |
| **6** | **Liveness (1 of 3 relayers offline)** | Relayer offline $\Rightarrow$ bridge halts | **SUCCESS** — 2-of-3 online relayers continue processing | High Availability |

---

### Gas Cost & Overhead Breakdown

Measured on an in-process EVM executing steady-state bridge relays for a 10 TOK deposit:

| Architecture / Configuration | Deployment Gas | Mint Execution Gas | $\Delta$ Gas vs. Naive | Relative Overhead |
|---|---:|---:|---:|---:|
| **Naive (1 relayer, no nonce, no limits)** | 616,875 | 49,060 | baseline | 0.0% |
| **+ Nonce & Domain Binding (1 relayer)** | 732,245 | 72,818 | +23,758 | +48.4% |
| **+ Rate Limit & Breaker (1-of-1)** | 1,949,760 | 86,038 | +36,978 | +75.4% |
| **Hardened 2-of-3 Multi-Sig** | 2,041,324 | 94,472 | +45,412 | +92.6% |
| **Hardened 3-of-3 Multi-Sig** | 2,041,312 | 102,918 | +53,858 | +109.8% |
| **Hardened 3-of-5 Multi-Sig** | 2,132,876 | 102,918 | +53,858 | +109.8% |
| **Hardened 5-of-5 Multi-Sig** | 2,132,876 | 119,833 | +70,773 | +144.3% |

#### Gas Analysis Insights:
1. **Nonce Cost**: Adding nonce verification adds ~23,758 gas. This is dominated by the initial zero-to-nonzero storage allocation (`SSTORE`) for `processed[depositId]` (~22,100 gas).
2. **Marginal Cost per Signature**: Each additional relayer signature costs **~8,446 gas** (comprising calldata bytes, `ecrecover` precompile call, and relayer mapping validation).
3. **Trade-Off**: The complete 2-of-3 hardened bridge requires ~94,472 gas per mint compared to 49,060 gas for the naive bridge (an absolute increase of ~45.4k gas). At a gas price of 20 gwei and \$3,000 ETH, the extra cost is approximately **\$0.0027 per transaction**—a negligible cost for eliminating catastrophic multi-million dollar exploit vectors.

---

## 5. Static Analysis Audit (Slither)

Static analysis was performed using Slither v0.11.6 on all project contracts:

```bash
npm run slither
```

### Audit Findings & Resolutions

1. **Reentrancy Event Ordering in `BridgeMint.sol` (Medium / Informational)**:
   - *Slither Flag*: Event `Minted` emitted after external call `wrapped.mint()` in naive contract.
   - *Analysis*: Demonstrates how the naive bridge fails to conform to the Checks-Effects-Interactions (CEI) pattern. In `HardenedBridgeMint.sol`, events are emitted and state updates (`processed[depositId] = true`, `mintedInWindow += amount`) occur *prior* to `wrapped.mint()`.

2. **Unprotected Initializer in `WrappedToken.sol` (High / Remediated)**:
   - *Issue*: `setMinter()` originally had no caller validation, allowing an attacker to front-run the deployer and claim the minter role.
   - *Remediation*: Added `require(msg.sender == deployer, "Only deployer");` and `require(newMinter != address(0));`.

3. **Block Timestamp Usage in `HardenedBridgeMint.sol` (Informational)**:
   - *Slither Flag*: Use of `block.timestamp` in rate-limiting calculations.
   - *Analysis*: Miners/validators can manipulate `block.timestamp` by small increments (~12-15 seconds on Ethereum). Because our rate-limiting window is 3,600 seconds (1 hour), a 15-second variance represents less than 0.4% drift and does not undermine rate-limiting security.

4. **Zero-Address Validation on Guardian (Low)**:
   - *Slither Flag*: `guardian_` parameter lacks a zero check in constructor.
   - *Analysis*: Setting `guardian = address(0)` is an accepted pattern to deploy a bridge without an emergency pause guardian (leaving pause powers strictly with the multi-sig owner).

---

## 6. Conclusion & Recommendations

The Bridge Sentry project demonstrates that securing cross-chain bridges requires defense-in-depth rather than relying on a single cryptographic mechanism:
1. **Nonces and domain separation** eliminate opportunistic replay attacks.
2. **Multi-signature thresholds** prevent single-key compromise from yielding unilateral authority.
3. **Rate limits and circuit breakers** provide fail-safe containment, ensuring that even under a total multi-sig threshold compromise, protocol capital loss is bounded and recoverable by governance.

**Known limitation:** the rate limit uses a fixed window that resets once per period. An attacker holding $M$ keys could mint up to `windowLimit` just before a reset and again just after, i.e. up to 2× the limit in a short time. A sliding-window or token-bucket limiter would close this gap and is the main recommended next step.

The complete code repository, test suite, and live demonstration scripts provide an end-to-end framework for analyzing and securing cross-chain infrastructure.

