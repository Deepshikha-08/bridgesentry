// Off-chain relayer: watches BridgeLock on Chain A and relays each Deposit to Chain B.
//   Naive mode:    1 relayer signs (to, amount) and submits.
//   Hardened mode: N relayers each independently sign the fully domain-bound message;
//                  M signatures (sorted by address) are submitted together.
//                  OFFLINE=1  simulates relayer index 1 being down (liveness with M-of-N).
// In production every relayer would be a separate machine/operator; here they are simulated in one
// process so the demo needs only one terminal.
import { Wallet, Contract, getBytes, solidityPackedKeccak256, formatUnits } from "ethers";
import { CHAIN_A_ID, CHAIN_B_ID, RELAYER_KEY, RELAYER_KEYS } from "./config.js";
import {
  loadAbi, loadDeployments, providers, sleep, hardenedMessageHash, signSorted, reason,
} from "./lib.js";

async function main() {
  const addrs = loadDeployments();
  const { providerA, providerB } = providers();
  const lock = new Contract(addrs.lock, loadAbi("BridgeLock"), providerA);

  const submitter = new Wallet(RELAYER_KEY, providerB); // pays gas on Chain B
  const hardened = addrs.mode === "hardened";
  const mint = new Contract(addrs.mint, loadAbi(hardened ? "HardenedBridgeMint" : "BridgeMint"), submitter);

  const offline = new Set((process.env.OFFLINE ?? "").split(",").filter(Boolean).map(Number));
  const signers = hardened
    ? RELAYER_KEYS.map((k) => new Wallet(k)).filter((_, i) => !offline.has(i))
    : [new Wallet(RELAYER_KEY)];

  if (hardened && signers.length < addrs.threshold) {
    console.warn(`WARNING: only ${signers.length} relayers online, threshold is ${addrs.threshold}. Mints will fail (liveness loss).`);
  }

  // Hardened mints are idempotent (processed[depositId]) so we can safely re-scan from genesis
  // after a restart. The naive relayer cannot tell what it already relayed, so it starts at the tip.
  let nextBlock = hardened ? 0 : (await providerA.getBlockNumber()) + 1;
  console.log(
    `[${addrs.mode}] relayer set: ${signers.map((s) => s.address.slice(0, 8)).join(", ")}` +
      (hardened ? ` (threshold ${addrs.threshold}-of-${addrs.relayers.length})` : "") +
      `\nWatching Chain A from block ${nextBlock}...`,
  );

  const pending: any[] = []; // deposits that could not be relayed yet (e.g. bridge paused)

  async function relay(depositId: bigint, sender: string, amount: bigint): Promise<boolean> {
    if (!hardened) {
      const hash = solidityPackedKeccak256(["address", "uint256"], [sender, amount]);
      const signature = await signers[0].signMessage(getBytes(hash));
      await (await mint.mintWithSignature(sender, amount, signature)).wait();
      console.log(`  -> minted ${formatUnits(amount, 18)} wTOK to ${sender}`);
      return true;
    }

    if (await mint.processed(depositId)) {
      console.log(`  -> deposit #${depositId} already processed, skipping`);
      return true;
    }
    const hash = hardenedMessageHash({
      sourceChainId: CHAIN_A_ID, sourceBridge: addrs.lock, destChainId: CHAIN_B_ID,
      destContract: addrs.mint, to: sender, amount, depositId,
    });
    const sigs = (await signSorted(hash, signers)).slice(0, addrs.threshold);
    try {
      const receipt = await (await mint.mintWithSignatures(sender, amount, depositId, sigs)).wait();
      const tripped = receipt.logs.some((l: any) => mint.interface.parseLog(l)?.name === "CircuitBreakerTripped");
      if (tripped) {
        console.log(`  !! CIRCUIT BREAKER TRIPPED by deposit #${depositId} (${formatUnits(amount, 18)}). Mint quarantined, bridge paused.`);
      } else {
        console.log(`  -> minted ${formatUnits(amount, 18)} wTOK to ${sender} with ${sigs.length} signatures (gas ${receipt.gasUsed})`);
      }
      return true;
    } catch (e) {
      console.log(`  xx relay of #${depositId} failed: ${reason(e)} — will retry`);
      return false;
    }
  }

  while (true) {
    // retry anything stuck (e.g. paused bridge was unpaused by the owner)
    for (let i = pending.length - 1; i >= 0; i--) {
      const p = pending[i];
      if (await relay(p.depositId, p.sender, p.amount)) pending.splice(i, 1);
    }

    const latest = await providerA.getBlockNumber();
    if (latest >= nextBlock) {
      const events = await lock.queryFilter(lock.filters.Deposit(), nextBlock, latest);
      for (const ev of events) {
        const { depositId, sender, amount } = (ev as any).args;
        console.log(`Deposit #${depositId} seen: ${sender} locked ${formatUnits(amount, 18)} TOK`);
        if (!(await relay(depositId, sender, amount))) pending.push({ depositId, sender, amount });
      }
      nextBlock = latest + 1;
    }
    await sleep(pending.length ? 5000 : 1000);
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
