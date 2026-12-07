// Operator console for the HARDENED bridge.
//   npm run admin                                   -> status (default)
//   ACTION=pause   npx hardhat run scripts/admin.ts  -> guardian pauses
//   ACTION=unpause npx hardhat run scripts/admin.ts  -> owner unpauses
//   ACTION=reject  [DEPOSIT_ID=n] ...               -> owner discards quarantined mint(s) (all if no id)
//   ACTION=release DEPOSIT_ID=n ...                 -> owner releases a quarantined mint after review
import { Wallet, Contract, formatUnits } from "ethers";
import { DEPLOYER_KEY, GUARDIAN_KEY } from "./config.js";
import { loadAbi, loadDeployments, providers, reason } from "./lib.js";

async function main() {
  const addrs = loadDeployments();
  if (addrs.mode !== "hardened") throw new Error("admin.ts only applies to the hardened bridge (MODE=hardened deploy).");
  const { providerA, providerB } = providers();
  const owner = new Wallet(DEPLOYER_KEY, providerB);
  const guardian = new Wallet(GUARDIAN_KEY, providerB);
  const mint = new Contract(addrs.mint, loadAbi("HardenedBridgeMint"), owner);
  const wrapped = new Contract(addrs.wrapped, loadAbi("WrappedToken"), providerB);
  const token = new Contract(addrs.token, loadAbi("TestToken"), providerA);

  const action = process.env.ACTION ?? "status";
  const id = process.env.DEPOSIT_ID ? BigInt(process.env.DEPOSIT_ID) : undefined;

  async function heldIds(): Promise<bigint[]> {
    const evs = await mint.queryFilter(mint.filters.CircuitBreakerTripped(), 0, "latest");
    const ids: bigint[] = [];
    for (const ev of evs) {
      const depId = (ev as any).args.depositId as bigint;
      if ((await mint.held(depId)).to !== "0x0000000000000000000000000000000000000000") ids.push(depId);
    }
    return ids;
  }

  try {
    if (action === "pause") await (await (mint.connect(guardian) as any).pause()).wait();
    else if (action === "unpause") await (await mint.unpause()).wait();
    else if (action === "release") {
      if (id === undefined) throw new Error("DEPOSIT_ID required");
      await (await mint.releaseHeld(id)).wait();
    } else if (action === "reject") {
      for (const h of id !== undefined ? [id] : await heldIds()) {
        await (await mint.rejectHeld(h)).wait();
        console.log(`Rejected quarantined mint for depositId ${h}`);
      }
    } else if (action !== "status") throw new Error(`Unknown ACTION=${action}`);
    if (action !== "status") console.log(`${action}: done`);
  } catch (e) {
    console.log(`${action} FAILED -> ${reason(e)}`);
  }

  const locked = await token.balanceOf(addrs.lock);
  const supply = await wrapped.totalSupply();
  console.log("\n--- Hardened bridge status ---");
  console.log(`paused:              ${await mint.paused()}`);
  console.log(`threshold:           ${await mint.threshold()}-of-${(await mint.relayers()).length}`);
  console.log(`maxPerTx:            ${formatUnits(await mint.maxPerTx(), 18)}`);
  console.log(`window remaining:    ${formatUnits(await mint.remainingInWindow(), 18)} / ${formatUnits(await mint.windowLimit(), 18)}`);
  console.log(`quarantined mints:   ${(await heldIds()).join(", ") || "none"}`);
  console.log(`locked on Chain A:   ${formatUnits(locked, 18)} TOK`);
  console.log(`wTOK supply:         ${formatUnits(supply, 18)}   unbacked: ${formatUnits(supply - locked, 18)}`);
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});

