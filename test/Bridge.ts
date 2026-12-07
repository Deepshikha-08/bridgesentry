import { expect } from "chai";
import { network } from "hardhat";
import { getBytes, parseUnits, solidityPackedKeccak256 } from "ethers";
import { hardenedMessageHash, signSorted } from "../scripts/lib.js";

const { ethers, networkHelpers } = await network.create();

const TEN = parseUnits("10", 18);
const MAX_PER_TX = parseUnits("100", 18);
const WINDOW = parseUnits("250", 18);
const WINDOW_SECONDS = 3600;

describe("BridgeLock (Chain A)", function () {
  it("locks tokens and emits sequential depositIds", async function () {
    const [user] = await ethers.getSigners();
    const token = await ethers.deployContract("TestToken");
    const lock = await ethers.deployContract("BridgeLock", [await token.getAddress()]);
    await token.approve(await lock.getAddress(), TEN * 2n);
    await expect(lock.deposit(TEN)).to.emit(lock, "Deposit").withArgs(0n, user.address, TEN);
    await expect(lock.deposit(TEN)).to.emit(lock, "Deposit").withArgs(1n, user.address, TEN);
    expect(await token.balanceOf(await lock.getAddress())).to.equal(TEN * 2n);
  });

  it("rejects zero deposits", async function () {
    const token = await ethers.deployContract("TestToken");
    const lock = await ethers.deployContract("BridgeLock", [await token.getAddress()]);
    await expect(lock.deposit(0)).to.be.revertedWith("Amount must be > 0");
  });
});

describe("WrappedToken", function () {
  it("only the deployer can set the minter (front-running fix)", async function () {
    const [, attacker] = await ethers.getSigners();
    const wrapped = await ethers.deployContract("WrappedToken");
    await expect(wrapped.connect(attacker).setMinter(attacker.address)).to.be.revertedWith("Only deployer");
  });
});

describe("Naive BridgeMint (before)", function () {
  async function naiveFixture() {
    const [, relayer, user, attacker] = await ethers.getSigners();
    const wrapped = await ethers.deployContract("WrappedToken");
    const mint = await ethers.deployContract("BridgeMint", [await wrapped.getAddress(), relayer.address]);
    await wrapped.setMinter(await mint.getAddress());
    const sign = (to: string, amount: bigint, signer = relayer) =>
      signer.signMessage(getBytes(solidityPackedKeccak256(["address", "uint256"], [to, amount])));
    return { wrapped, mint, relayer, user, attacker, sign };
  }

  it("is VULNERABLE to replay: one signature mints repeatedly", async function () {
    const { wrapped, mint, user, attacker, sign } = await networkHelpers.loadFixture(naiveFixture);
    const sig = await sign(user.address, TEN);
    for (let i = 0; i < 4; i++) await mint.connect(attacker).mintWithSignature(user.address, TEN, sig);
    expect(await wrapped.totalSupply()).to.equal(TEN * 4n); // only 10 was ever locked
  });

  it("is VULNERABLE to a single leaked relayer key", async function () {
    const { wrapped, mint, attacker, relayer, sign } = await networkHelpers.loadFixture(naiveFixture);
    const big = parseUnits("1000000", 18);
    await mint.connect(attacker).mintWithSignature(attacker.address, big, await sign(attacker.address, big, relayer));
    expect(await wrapped.balanceOf(attacker.address)).to.equal(big);
  });

  it("still rejects a signature from a non-relayer", async function () {
    const { mint, attacker, sign } = await networkHelpers.loadFixture(naiveFixture);
    await expect(
      mint.mintWithSignature(attacker.address, TEN, await sign(attacker.address, TEN, attacker)),
    ).to.be.revertedWith("Invalid relayer signature");
  });
});

describe("HardenedBridgeMint (after)", function () {
  async function hardenedFixture() {
    const signers = await ethers.getSigners();
    const [owner, user, attacker, guardian] = signers;
    const relayers = signers.slice(10, 13); // 3 relayers
    const sourceBridge = signers[19].address; // stand-in for BridgeLock address on Chain A
    const chainId = (await ethers.provider.getNetwork()).chainId;
    const wrapped = await ethers.deployContract("WrappedToken");
    const mint = await ethers.deployContract("HardenedBridgeMint", [
      await wrapped.getAddress(), chainId, sourceBridge, relayers.map((r) => r.address), 2,
      MAX_PER_TX, WINDOW, WINDOW_SECONDS, guardian.address,
    ]);
    await wrapped.setMinter(await mint.getAddress());
    const mintAddr = await mint.getAddress();
    const sigs = (to: string, amount: bigint, id: bigint, keys = relayers.slice(0, 2)) =>
      signSorted(
        hardenedMessageHash({ sourceChainId: chainId, sourceBridge, destChainId: chainId, destContract: mintAddr, to, amount, depositId: id }),
        keys,
      );
    return { wrapped, mint, owner, user, attacker, guardian, relayers, sigs };
  }

  it("off-chain hash matches on-chain messageHash()", async function () {
    const { mint, user } = await networkHelpers.loadFixture(hardenedFixture);
    const chainId = (await ethers.provider.getNetwork()).chainId;
    const signers = await ethers.getSigners();
    expect(await mint.messageHash(user.address, TEN, 7n)).to.equal(
      hardenedMessageHash({ sourceChainId: chainId, sourceBridge: signers[19].address, destChainId: chainId, destContract: await mint.getAddress(), to: user.address, amount: TEN, depositId: 7n }),
    );
  });

  it("mints with M-of-N valid signatures", async function () {
    const { wrapped, mint, user, sigs } = await networkHelpers.loadFixture(hardenedFixture);
    await expect(mint.mintWithSignatures(user.address, TEN, 0n, await sigs(user.address, TEN, 0n)))
      .to.emit(mint, "Minted").withArgs(user.address, TEN, 0n);
    expect(await wrapped.balanceOf(user.address)).to.equal(TEN);
  });

  describe("D1 multi-signature", function () {
    it("rejects fewer than M signatures (1 stolen key)", async function () {
      const { mint, attacker, relayers, sigs } = await networkHelpers.loadFixture(hardenedFixture);
      await expect(mint.mintWithSignatures(attacker.address, TEN, 0n, await sigs(attacker.address, TEN, 0n, [relayers[0]])))
        .to.be.revertedWithCustomError(mint, "InsufficientSignatures").withArgs(1n, 2n);
    });

    it("rejects signatures from non-relayers", async function () {
      const { mint, attacker, user, sigs } = await networkHelpers.loadFixture(hardenedFixture);
      await expect(mint.mintWithSignatures(attacker.address, TEN, 0n, await sigs(attacker.address, TEN, 0n, [attacker, user])))
        .to.be.revertedWithCustomError(mint, "NotRelayer");
    });

    it("rejects the same signature counted twice", async function () {
      const { mint, attacker, relayers, sigs } = await networkHelpers.loadFixture(hardenedFixture);
      const [s] = await sigs(attacker.address, TEN, 0n, [relayers[0]]);
      await expect(mint.mintWithSignatures(attacker.address, TEN, 0n, [s, s]))
        .to.be.revertedWithCustomError(mint, "SignersNotSortedOrDuplicate");
    });

    it("rejects signatures bound to different parameters", async function () {
      const { mint, attacker, user, sigs } = await networkHelpers.loadFixture(hardenedFixture);
      const valid = await sigs(user.address, TEN, 0n);
      await expect(mint.mintWithSignatures(attacker.address, TEN, 0n, valid)).to.be.revertedWithCustomError(mint, "NotRelayer");
    });
  });

  describe("D2 nonce replay protection", function () {
    it("rejects an exact replay", async function () {
      const { mint, user, attacker, sigs } = await networkHelpers.loadFixture(hardenedFixture);
      const s = await sigs(user.address, TEN, 0n);
      await mint.mintWithSignatures(user.address, TEN, 0n, s);
      await expect(mint.connect(attacker).mintWithSignatures(user.address, TEN, 0n, s))
        .to.be.revertedWithCustomError(mint, "AlreadyProcessed").withArgs(0n);
    });

    it("rejects a replay with a bumped nonce (signature no longer matches)", async function () {
      const { mint, user, attacker, sigs } = await networkHelpers.loadFixture(hardenedFixture);
      const s = await sigs(user.address, TEN, 0n);
      await mint.mintWithSignatures(user.address, TEN, 0n, s);
      await expect(mint.connect(attacker).mintWithSignatures(user.address, TEN, 1n, s))
        .to.be.revertedWithCustomError(mint, "NotRelayer");
    });
  });

  describe("D3 rate limit & circuit breaker", function () {
    it("an over-maxPerTx mint is quarantined and pauses the bridge", async function () {
      const { wrapped, mint, attacker, sigs } = await networkHelpers.loadFixture(hardenedFixture);
      const big = parseUnits("1000000", 18);
      await expect(mint.mintWithSignatures(attacker.address, big, 0n, await sigs(attacker.address, big, 0n)))
        .to.emit(mint, "CircuitBreakerTripped");
      expect(await mint.paused()).to.equal(true);
      expect(await wrapped.totalSupply()).to.equal(0n);
      expect((await mint.held(0n)).amount).to.equal(big);
      await expect(mint.mintWithSignatures(attacker.address, TEN, 1n, await sigs(attacker.address, TEN, 1n)))
        .to.be.revertedWithCustomError(mint, "BridgePaused");
    });

    it("bounds salami attacks to the window limit, resets after the window", async function () {
      const { wrapped, mint, attacker, sigs } = await networkHelpers.loadFixture(hardenedFixture);
      for (let i = 0n; i < 2n; i++) await mint.mintWithSignatures(attacker.address, MAX_PER_TX, i, await sigs(attacker.address, MAX_PER_TX, i));
      expect(await mint.remainingInWindow()).to.equal(WINDOW - 2n * MAX_PER_TX);
      // 3rd full chunk would exceed 250 -> trips
      await expect(mint.mintWithSignatures(attacker.address, MAX_PER_TX, 2n, await sigs(attacker.address, MAX_PER_TX, 2n)))
        .to.emit(mint, "CircuitBreakerTripped");
      expect(await wrapped.totalSupply()).to.equal(2n * MAX_PER_TX);

      await mint.unpause();
      await networkHelpers.time.increase(WINDOW_SECONDS);
      expect(await mint.remainingInWindow()).to.equal(WINDOW);
      await mint.mintWithSignatures(attacker.address, MAX_PER_TX, 3n, await sigs(attacker.address, MAX_PER_TX, 3n));
    });

    it("guardian can pause but only the owner can unpause", async function () {
      const { mint, guardian, attacker } = await networkHelpers.loadFixture(hardenedFixture);
      await expect(mint.connect(attacker).pause()).to.be.revertedWithCustomError(mint, "NotGuardianOrOwner");
      await mint.connect(guardian).pause();
      await expect(mint.connect(guardian).unpause()).to.be.revertedWithCustomError(mint, "OwnableUnauthorizedAccount");
      await mint.unpause();
      expect(await mint.paused()).to.equal(false);
    });

    it("owner can release a legit quarantined mint or reject a forged one", async function () {
      const { wrapped, mint, user, attacker, sigs } = await networkHelpers.loadFixture(hardenedFixture);
      const big = parseUnits("150", 18);
      await mint.mintWithSignatures(user.address, big, 0n, await sigs(user.address, big, 0n));
      await mint.mintWithSignatures(attacker.address, big, 1n, await sigs(attacker.address, big, 1n)).catch(() => {}); // paused
      await mint.releaseHeld(0n);
      expect(await wrapped.balanceOf(user.address)).to.equal(big);
      await expect(mint.releaseHeld(0n)).to.be.revertedWithCustomError(mint, "NothingHeld");
      await expect(mint.connect(attacker).releaseHeld(0n)).to.be.revertedWithCustomError(mint, "OwnableUnauthorizedAccount");
    });
  });

  it("rejects invalid constructor config", async function () {
    const [a, b] = await ethers.getSigners();
    const wrapped = await ethers.deployContract("WrappedToken");
    const factory = await ethers.getContractFactory("HardenedBridgeMint");
    await expect(
      ethers.deployContract("HardenedBridgeMint", [await wrapped.getAddress(), 1, a.address, [a.address, b.address], 3, MAX_PER_TX, WINDOW, 1, a.address]),
    ).to.be.revertedWithCustomError(factory, "InvalidConfig");
    await expect(
      ethers.deployContract("HardenedBridgeMint", [await wrapped.getAddress(), 1, a.address, [a.address, a.address], 1, MAX_PER_TX, WINDOW, 1, a.address]),
    ).to.be.revertedWithCustomError(factory, "InvalidConfig");
  });
});

