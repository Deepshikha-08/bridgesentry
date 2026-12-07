// Deploys the bridge to the two local chains.
//   MODE=naive    npx hardhat run scripts/deploy.ts   (default)
//   MODE=hardened npx hardhat run scripts/deploy.ts
import { Wallet, ContractFactory, parseUnits } from "ethers";
import * as fs from "fs";
import {
  CHAIN_A_ID, DEPLOYER_KEY, RELAYER_KEY, RELAYER_KEYS, THRESHOLD, GUARDIAN_KEY,
  MAX_PER_TX, WINDOW_LIMIT, WINDOW_SECONDS, type BridgeMode,
} from "./config.js";
import { loadArtifact, providers, type Deployments } from "./lib.js";

async function deploy(name: string, wallet: Wallet, args: any[] = []) {
  const { abi, bytecode } = loadArtifact(name);
  const factory = new ContractFactory(abi, bytecode, wallet);
  const contract = await factory.deploy(...args);
  await contract.waitForDeployment();
  const address = await contract.getAddress();
  const receipt = await contract.deploymentTransaction()!.wait();
  console.log(`${name.padEnd(20)} ${address}   (deploy gas: ${receipt!.gasUsed})`);
  return { contract, address };
}

async function main() {
  const mode = (process.env.MODE ?? "naive") as BridgeMode;
  if (mode !== "naive" && mode !== "hardened") throw new Error(`Unknown MODE=${mode}`);
  console.log(`=== Deploying ${mode.toUpperCase()} bridge ===`);

  const { providerA, providerB } = providers();
  const deployerA = new Wallet(DEPLOYER_KEY, providerA);
  const deployerB = new Wallet(DEPLOYER_KEY, providerB);

  console.log("--- Chain A ---");
  const token = await deploy("TestToken", deployerA);
  const lock = await deploy("BridgeLock", deployerA, [token.address]);

  console.log("--- Chain B ---");
  const wrapped = await deploy("WrappedToken", deployerB);

  let mint;
  let relayers: string[];
  let threshold: number;
  let guardian: string | undefined;

  if (mode === "naive") {
    relayers = [new Wallet(RELAYER_KEY).address];
    threshold = 1;
    mint = await deploy("BridgeMint", deployerB, [wrapped.address, relayers[0]]);
  } else {
    relayers = RELAYER_KEYS.map((k) => new Wallet(k).address);
    threshold = THRESHOLD;
    guardian = new Wallet(GUARDIAN_KEY).address;
    mint = await deploy("HardenedBridgeMint", deployerB, [
      wrapped.address,
      CHAIN_A_ID,
      lock.address,
      relayers,
      threshold,
      parseUnits(MAX_PER_TX, 18),
      parseUnits(WINDOW_LIMIT, 18),
      WINDOW_SECONDS,
      guardian,
    ]);
    console.log(`  relayers: ${threshold}-of-${relayers.length}  maxPerTx: ${MAX_PER_TX}  window: ${WINDOW_LIMIT}/${WINDOW_SECONDS}s`);
  }

  await (await (wrapped.contract as any).setMinter(mint.address)).wait();
  console.log(`wTOK minter set to ${mode} mint contract (${mint.address})`);

  const out: Deployments = {
    mode,
    token: token.address,
    lock: lock.address,
    wrapped: wrapped.address,
    mint: mint.address,
    relayers,
    threshold,
    guardian,
  };
  fs.writeFileSync("deployments.json", JSON.stringify(out, null, 2));
  console.log("Saved addresses to deployments.json");
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
