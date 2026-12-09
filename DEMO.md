# Bridge Sentry — Live Demonstration Guide

This guide walks through the live demonstration of **Bridge Sentry**, comparing the deliberately naive lock-and-mint bridge against the hardened version across two simulated local blockchains.

---

## 0. Prerequisites & Setup

Requires **Node.js 22+**. Install dependencies and build the contracts:

```bash
# Optional: a local venv with Slither (and, if you use nodeenv, node/npm).
# It is not committed; create it once with:
#   python3 -m venv venv && ./venv/bin/pip install slither-analyzer
source venv/bin/activate   # skip if you use a system-wide Node.js

# Install dependencies (if not already done)
npm install

# Compile contracts and generate TypeScript types
npm run build
```

---

## 1. Automated Fast Demonstration (No Multiple Terminals Needed)

For quick grading or test verification without opening 4 terminal windows, you can run the evaluation script:

```bash
npm run evaluate
```

This runs an in-process Hardhat chain, deploys both naive and hardened bridges side by side, executes the replay and forge attacks, measures the exact gas cost of each defense, and outputs `docs/evaluation-results.md`.

To run the unit test suite:
```bash
npm test
```

---

## 2. Interactive Multi-Terminal Live Demo (Two Blockchains Side-by-Side)

To demonstrate the full inter-blockchain communication, attack execution, and circuit breaker trip live:

### Terminal 1: Chain A (Source Chain, Port 8545)
```bash
source venv/bin/activate
npm run chain:a
```
_Wait until you see `Started HTTP and WebSocket JSON-RPC server at http://127.0.0.1:8545/`._

---

### Terminal 2: Chain B (Destination Chain, Port 8546)
```bash
source venv/bin/activate
npm run chain:b
```
_Wait until you see `Started HTTP and WebSocket JSON-RPC server at http://127.0.0.1:8546/`._

---

### Terminal 3: Relayer Daemon (Listens on Chain A, Relays to Chain B)
_Don't start it yet._ The relayer reads `deployments.json` once when it starts, so it must be started **after** a deploy, and restarted after every new deploy. Steps A.1 and B.1 below say when.

---

### Terminal 4: User, Attacker & Admin Commands

#### A. The "Before" Baseline (Naive Bridge)

1. **Deploy Naive Bridge:**
   ```bash
   npm run deploy:naive
   ```
   Then, in **Terminal 3**, start the relayer:
   ```bash
   source venv/bin/activate   # skip if you use a system-wide Node.js
   npm run relayer
   ```
   _It watches for `Deposit` events on Chain A and submits signed mint transactions to Chain B._

2. **Legitimate User Deposit:**
   ```bash
   npm run deposit
   ```
   - User locks 10 TOK on Chain A.
   - Relayer detects the deposit event and signs `(to, amount)`.
   - Chain B mints 10 wTOK.
   - **Status**: 10 TOK locked, 10 wTOK minted (100% collateralized).

3. **Attack #1 — Replay Attack:**
   ```bash
   npm run attack:replay
   ```
   - Attacker copies the transaction from Chain B's public mempool.
   - Attacker submits the identical call 3 times.
   - **Result**: All 3 replays succeed! 40 wTOK minted from 10 TOK collateral. 30 unbacked wTOK created. The bridge is insolvent.

4. **Attack #2 — Forged Message (Compromised Relayer):**
   ```bash
   npm run attack:forge
   ```
   - Attacker steals the single relayer's private key.
   - Attacker creates a message for 1,000,000 wTOK out of thin air.
   - **Result**: Mint contract accepts the signature. Attacker gains 1,000,000 wTOK with zero collateral on Chain A.

---

#### B. The "After" Hardened Bridge

1. **Deploy Hardened Bridge:**

   First stop the relayer in **Terminal 3** with `Ctrl+C`. It would otherwise keep relaying to the old naive bridge. Then, in Terminal 4:
   ```bash
   npm run deploy:hardened
   ```
   Restart the relayer in **Terminal 3** so it picks up the new deployment:
   ```bash
   npm run relayer
   ```
   - Deploys `HardenedBridgeMint` with:
     - 2-of-3 multi-relayer threshold.
     - EIP-712 / domain-bound message hashing (`sourceChainId`, `sourceBridge`, `destChainId`, `destContract`, `to`, `amount`, `depositId`).
     - Rate limiter: max 100 wTOK per transaction, max 250 wTOK per 1-hour window.
     - Circuit breaker & quarantine state.

2. **Legitimate User Deposit:**
   ```bash
   npm run deposit
   ```
   - User locks 10 TOK on Chain A.
   - Terminal 3 shows relayer gathering sorted signatures from 2 independent relayers.
   - User receives 10 wTOK on Chain B.
   - **Status**: 10 TOK locked, 10 wTOK minted (100% collateralized).

3. **Attack #1 — Replay Attack Against Hardened Bridge:**
   ```bash
   npm run attack:replay
   ```
   - **Exact replay**: Blocked by `AlreadyProcessed(0)` (Nonce protection).
   - **Nonce bumping**: Blocked by `NotRelayer` (Cryptographic domain binding fails when calldata is altered).
   - **Recipient redirection**: Blocked by `NotRelayer`.
   - **Result**: 0 of 5 replay attempts succeed. Bridge remains 100% collateralized.

4. **Attack #2 — Forged Message Against Hardened Bridge:**
   ```bash
   npm run attack:forge
   ```
   - **Scenario A (Attacker's own key)**: Blocked by `InsufficientSignatures(1, 2)`.
   - **Scenario B (1 stolen relayer key)**: Blocked by `InsufficientSignatures(1, 2)`.
   - **Scenario C (1 stolen key submitted twice)**: Blocked by `SignersNotSortedOrDuplicate`.
   - **Scenario D (Attacker steals 2 keys — threshold broken!)**:
     - Attacker attempts a "salami" attack (submitting chunks under limits). Mints succeed only up to 240 wTOK (bounded by window limit).
     - Attacker attempts a greedy 1,000,000 wTOK mint: **CIRCUIT BREAKER TRIPS!**
     - The mint is **quarantined** into `held[depositId]`.
     - The contract automatically emits `CircuitBreakerTripped` and enters `paused = true`.
     - Any subsequent mint reverts with `BridgePaused()`.

5. **Operator / Admin Response (Circuit Breaker Remediation):**
   ```bash
   # Check bridge status
   npm run admin

   # Reject the quarantined forged mint
   ACTION=reject npm run admin

   # Unpause the bridge after threat is neutralized
   ACTION=unpause npm run admin

   # Verify final bridge status
   npm run admin
   ```

---

## 3. Static Analysis Check (Slither)

Run the Slither static analysis suite:

```bash
npm run slither
```

Output is recorded in `results/slither.txt` and summarized in `REPORT.md`.

