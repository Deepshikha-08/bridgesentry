// Shared helpers for the live two-chain scripts (deploy / relayer / deposit / attacks / admin).
import {
  JsonRpcProvider, AbiCoder, keccak256, toUtf8Bytes, getBytes,
} from "ethers";
import * as fs from "fs";
import { CHAIN_A_URL, CHAIN_B_URL, type BridgeMode } from "./config.js";

export function loadArtifact(name: string) {
  return JSON.parse(fs.readFileSync(`artifacts/contracts/${name}.sol/${name}.json`, "utf8"));
}

export function loadAbi(name: string) {
  return loadArtifact(name).abi;
}

export interface Deployments {
  mode: BridgeMode;
  token: string;
  lock: string;
  wrapped: string;
  mint: string;
  relayers: string[];
  threshold: number;
  guardian?: string;
}

export function loadDeployments(): Deployments {
  if (!fs.existsSync("deployments.json")) {
    throw new Error("deployments.json not found. Run the deploy script first (npm run deploy:naive | deploy:hardened).");
  }
  return JSON.parse(fs.readFileSync("deployments.json", "utf8"));
}

export function mintContractName(mode: BridgeMode) {
  return mode === "hardened" ? "HardenedBridgeMint" : "BridgeMint";
}

// cacheTimeout: -1 disables ethers' internal caching so we always see the freshest block
export function providers() {
  const opts = { cacheTimeout: -1 };
  return {
    providerA: new JsonRpcProvider(CHAIN_A_URL, undefined, opts),
    providerB: new JsonRpcProvider(CHAIN_B_URL, undefined, opts),
  };
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Must match HardenedBridgeMint.messageHash() byte-for-byte. */
export function hardenedMessageHash(p: {
  sourceChainId: bigint | number;
  sourceBridge: string;
  destChainId: bigint | number;
  destContract: string;
  to: string;
  amount: bigint;
  depositId: bigint;
}) {
  return keccak256(
    AbiCoder.defaultAbiCoder().encode(
      ["bytes32", "uint256", "address", "uint256", "address", "address", "uint256", "uint256"],
      [
        keccak256(toUtf8Bytes("BridgeSentry.Mint.v1")),
        p.sourceChainId, p.sourceBridge, p.destChainId, p.destContract,
        p.to, p.amount, p.depositId,
      ],
    ),
  );
}

/** Each wallet signs independently; result is sorted by signer address as the contract requires. */
export interface MessageSigner {
  address: string;
  signMessage(message: Uint8Array): Promise<string>;
}

export async function signSorted(hash: string, signers: MessageSigner[]) {
  const sigs = await Promise.all(
    signers.map(async (w) => ({ addr: w.address.toLowerCase(), sig: await w.signMessage(getBytes(hash)) })),
  );
  sigs.sort((a, b) => (BigInt(a.addr) < BigInt(b.addr) ? -1 : 1));
  return sigs.map((s) => s.sig);
}

/** Pull the most human-readable reason out of an ethers error (custom error name, require string, ...). */
export function reason(e: any): string {
  if (e?.revert?.name) return `${e.revert.name}(${e.revert.args?.join(", ") ?? ""})`;
  const fullText: string = [
    e?.info?.error?.message,
    e?.error?.message,
    e?.data?.message,
    e?.shortMessage,
    e?.reason,
    e?.message,
    String(e),
  ]
    .filter(Boolean)
    .join(" ");

  const m =
    fullText.match(/custom error '([^']+)'/) ??
    fullText.match(/reason string '([^']+)'/);
  if (m) return m[1];
  return e?.shortMessage ?? e?.reason ?? e?.message ?? String(e);
}

/** Persist an attack outcome so the "before"/"after" baseline is reproducible evidence. */
export function saveResult(name: string, data: Record<string, unknown>) {
  fs.mkdirSync("results", { recursive: true });
  const file = `results/${name}.json`;
  const replacer = (_k: string, v: unknown) => (typeof v === "bigint" ? v.toString() : v);
  fs.writeFileSync(file, JSON.stringify({ ...data, timestamp: new Date().toISOString() }, replacer, 2));
  console.log(`\nResult saved to ${file}`);
}
