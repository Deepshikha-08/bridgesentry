# Bridge Sentry 🛡️
> Cross-Chain Vulnerability Analysis, Attack Simulation & Defensive Engineering

Bridge Sentry is a comprehensive, empirical research and engineering project demonstrating the security mechanics of cross-chain token bridges (lock-and-mint model). It contrasts a deliberately vulnerable baseline bridge with a production-grade, hardened bridge across two simulated local blockchains.

---

## Project Structure

```
├── contracts/
│   ├── BridgeLock.sol           # Chain A: Token lock/deposit contract
│   ├── TestToken.sol            # Chain A: Underlying ERC20 collateral token (TOK)
│   ├── WrappedToken.sol         # Chain B: Mintable wrapped ERC20 token (wTOK)
│   ├── BridgeMint.sol           # Chain B: NAIVE bridge (no nonce, 1 relayer, no limits)
│   ├── NonceBridgeMint.sol      # Chain B: Ablation test contract (nonce protection only)
│   └── HardenedBridgeMint.sol   # Chain B: HARDENED bridge (M-of-N, nonces, rate limit, breaker)
├── test/
│   └── Bridge.ts                # Full Hardhat unit & integration test suite (19 tests)
├── scripts/
│   ├── config.ts                # Network RPCs, keys, threshold and rate limit configurations
│   ├── lib.ts                   # EIP-712-style hashing, sorted multi-signatures, error helpers
│   ├── check-chains.ts          # Chain connectivity & block number checker
│   ├── deploy.ts                # Dual-chain deployment script (MODE=naive | MODE=hardened)
│   ├── relayer.ts               # Cross-chain relayer daemon (event listener + batch submitter)
│   ├── deposit.ts               # Legitimate user deposit script
│   ├── attack-replay.ts         # Phase 3/4: Mempool transaction replay attack
│   ├── attack-forge.ts          # Phase 3/4: Forged message / compromised relayer attack
│   ├── admin.ts                 # Operator console (status, pause, unpause, release/reject quarantined)
│   ├── evaluate.ts              # Phase 5: Self-contained before/after attack benchmark & gas evaluator
│   └── run-slither.sh           # Phase 5: Slither static analysis runner
├── results/                     # Persisted attack proofs (JSON) and Slither report
├── docs/
│   └── evaluation-results.md    # Generated empirical comparison and gas benchmarks
├── hardhat.config.ts            # Solidity 0.8.34, local Chain A / Chain B networks
├── package.json                 # npm scripts (see table below)
├── DEMO.md                      # Live demonstration guide (step-by-step terminal walkthrough)
└── REPORT.md                    # Comprehensive final report mapped to course syllabus units
```

---

## Quickstart

### Prerequisites
- **Node.js 22+** and npm (required by Hardhat 3)
- **Python 3.10+**, only for the optional Slither static-analysis step

### 1. Installation & Build
```bash
git clone https://github.com/Deepshikha-08/bridgesentry.git
cd bridgesentry
npm install
npm run build
```

Optional, for Slither: create a local virtual environment (not committed to the repo):
```bash
python3 -m venv venv
./venv/bin/pip install slither-analyzer
```
`scripts/run-slither.sh` picks up `./venv` automatically.

### 2. Run Test Suite
```bash
npm test
```
Runs 19 tests covering unit behavior, attacks on naive contracts, and hardening assertions.

### 3. Run Self-Contained Evaluation
```bash
npm run evaluate
```
Spins up an in-process Hardhat chain, deploys both naive and hardened bridges side-by-side, simulates all attacks, measures exact gas costs, and outputs `docs/evaluation-results.md`.

### 4. Run Static Analysis (Slither)
```bash
npm run slither
```
Runs Slither across all contracts and writes results to `results/slither.txt`.

---

## Phase Breakdown

- **Phase 1 — Foundations**: Dual local chains (Chain A on `8545`, Chain B on `8546`), lock-and-mint architecture, relayer trust model.
- **Phase 2 — Naive Bridge**: `BridgeLock.sol`, `WrappedToken.sol`, single-relayer `BridgeMint.sol`, and `relayer.ts`.
- **Phase 3 — Attack Simulation**: 
  - `npm run attack:replay` — Replays legitimate mint messages to extract unbacked tokens.
  - `npm run attack:forge` — Forges signatures with a leaked relayer key to mint 1,000,000 unbacked tokens.
- **Phase 4 — Hardening**: `HardenedBridgeMint.sol` implementing:
  - $M$-of-$N$ multi-signature validation with sorted signer deduplication.
  - Sequential `depositId` nonces + cryptographic domain separation.
  - Fixed-window (hourly) rate limiting & automated circuit breaker quarantine.
- **Phase 5 — Evaluation & Documentation**: 
  - Before/after comparison table & gas overhead metrics (`docs/evaluation-results.md`).
  - Slither security audit report (`results/slither.txt`).
  - Comprehensive syllabus-mapped report (`REPORT.md`).
  - Step-by-step live demonstration script (`DEMO.md`).

---

## npm Scripts

| Script | What it does |
|---|---|
| `npm run build` | Compile contracts |
| `npm test` | Run the test suite |
| `npm run chain:a` / `npm run chain:b` | Start local Chain A (8545, id 31337) / Chain B (8546, id 31338) |
| `npm run check` | Verify both chains are reachable |
| `npm run deploy:naive` / `npm run deploy:hardened` | Deploy the naive or hardened bridge to both chains |
| `npm run relayer` | Run the relayer daemon |
| `npm run deposit` | Make a legitimate deposit on Chain A |
| `npm run attack:replay` / `npm run attack:forge` | Run the attack simulations |
| `npm run admin` | Operator console (status, pause/unpause, release/reject quarantined mints) |
| `npm run evaluate` | Before/after benchmark, writes `docs/evaluation-results.md` |
| `npm run slither` | Static analysis, writes `results/slither.txt` |

---

## Security Note

`scripts/config.ts` contains **Hardhat's well-known public test private keys** (the same for every Hardhat install). They are only for the local demo chains. Never send real funds to these addresses or reuse them on any public network. Real keys belong in `npx hardhat keystore` or a `.env` file, both excluded from git.

For detailed instructions on running the live two-chain demo, see **[DEMO.md](DEMO.md)**.
