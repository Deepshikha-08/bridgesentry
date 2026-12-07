// Legitimate user flow: approve + deposit TOK on Chain A, then wait for the relayer to mint wTOK on Chain B.
//   AMOUNT=10 npx hardhat run scripts/deposit.ts    (default 10)
import { Wallet, Contract, parseUnits, formatUnits } from "ethers";
import { DEPLOYER_KEY } from "./config.js";
import { loadAbi, loadDeployments, providers, sleep } from "./lib.js";

async function main() {
  const addrs = loadDeployments();
  const { providerA, providerB } = providers();

  const user = new Wallet(DEPLOYER_KEY, providerA);
  const token = new Contract(addrs.token, loadAbi("TestToken"), user);
  const lock = new Contract(addrs.lock, loadAbi("BridgeLock"), user);
  const wrapped = new Contract(addrs.wrapped, loadAbi("WrappedToken"), providerB);

  const human = process.env.AMOUNT ?? "10";
  const amount = parseUnits(human, 18);
  const before = await wrapped.balanceOf(user.address);

  await (await token.approve(addrs.lock, amount)).wait();
  console.log(`Approved bridge to take ${human} TOK`);
  const receipt = await (await lock.deposit(amount)).wait();
  const ev = receipt.logs.map((l: any) => lock.interface.parseLog(l)).find((p: any) => p?.name === "Deposit");
  console.log(`Deposited ${human} TOK into BridgeLock on Chain A (depositId #${ev?.args.depositId}, gas ${receipt.gasUsed})`);

  console.log("Waiting for relayer...");
  let delivered = false;
  for (let i = 0; i < 15; i++) {
    await sleep(1000);
    if ((await wrapped.balanceOf(user.address)) > before) { delivered = true; break; }
  }
  if (!delivered) console.log("Not delivered within 15s (relayer down, bridge paused, or mint quarantined).");

  const locked = await token.balanceOf(addrs.lock);
  const minted = await wrapped.balanceOf(user.address);
  const supply = await wrapped.totalSupply();
  console.log(`Locked on Chain A:   ${formatUnits(locked, 18)} TOK`);
  console.log(`User wTOK balance:   ${formatUnits(minted, 18)} wTOK`);
  console.log(`wTOK total supply:   ${formatUnits(supply, 18)} wTOK  ${supply === locked ? "(fully backed)" : "(MISMATCH!)"}`);
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
