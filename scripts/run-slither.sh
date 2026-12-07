#!/usr/bin/env bash
# Phase 5: static analysis of OUR contracts with Slither (supplementary to the attack tests).
# Install once:  pip install slither-analyzer     (inside ./venv or pipx)
# Hardhat 3's artifact layout isn't read by crytic-compile yet, so we point Slither straight at
# each source file, reusing the solc binary Hardhat already downloaded.
set -uo pipefail
cd "$(dirname "$0")/.."

# Auto-detect project virtual environment if active or present
if [ -d "venv" ]; then
  export VIRTUAL_ENV="$PWD/venv"
  export PATH="$VIRTUAL_ENV/bin:$PATH"
fi

SOLC="$(ls -d "$HOME"/.cache/hardhat-nodejs/compilers-v3/linux-amd64/solc-*0.8.34* 2>/dev/null | head -1)"
[ -z "$SOLC" ] && SOLC="solc"
command -v slither >/dev/null || { echo "slither not found: run ./venv/bin/pip install slither-analyzer"; exit 1; }

mkdir -p results
OUT=results/slither.txt
: > "$OUT"
for c in BridgeLock WrappedToken BridgeMint HardenedBridgeMint; do
  echo "================ $c ================" | tee -a "$OUT"
  slither "contracts/$c.sol" \
    --solc "$SOLC" \
    --solc-remaps "@openzeppelin/=node_modules/@openzeppelin/" \
    --filter-paths "node_modules" \
    --exclude-dependencies 2>&1 | tee -a "$OUT"
done
echo "Saved full output to $OUT"

