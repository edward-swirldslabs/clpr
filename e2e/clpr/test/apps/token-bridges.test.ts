/**
 * CLPR token bridges (docs/test-catalog/clpr/apps/token-bridges.md), three use cases that move a
 * fungible token over a pair's main channel (fixtures/contracts/src/{LockAndWrap,LockAndUnlock,BurnAndMint}.sol):
 *
 *   - lock and wrap (TB1–TB3): WrapLockBridge escrows the token on the source and messages WrapMintBridge,
 *     which mints the wrapped token registered for it;
 *   - lock and unlock (TB4–TB7): PoolLockBridge escrows the canonical token and messages PoolUnlockBridge,
 *     which pays out of a pre-funded pool of the destination token;
 *   - burn and mint (TB8, TB9): BurnBridge burns the token on the source and messages MintTokenBridge,
 *     which mints the mapped token. The combined supply is constant.
 *
 * A binding of a source and a destination deploys a use case's contracts the first time one of its
 * cases runs there, so its cases share them, in order. Burn and mint deploys one token, one burn bridge
 * and one mint bridge on each endpoint of a pair, once per run, and both directions use them. TB3 and
 * TB7, bound to a destination alone, deploy what they check.
 */

import { beforeAll, expect } from "vitest";
import { bindCases } from "#shared/catalog/runtime.js";
import {
  deliveryWaitMs,
  roundTripTimeoutMs,
  ReplyStatus,
  SETUP_TIMEOUT_MS,
  addressBytes,
  fixtureAbi,
  logsOf,
  pollUntil,
  randomAddress,
  revertOf,
  sameAddress,
  waitForContractEvent,
} from "../helpers/app-harness.js";
import {
  UNLIMITED,
  callAsService,
  callFrom,
  once,
  tokens,
  transferPayload,
  unusedChannelId,
  type Contract,
} from "../helpers/apps.js";
import { loadRoleHandles, type Channel, type ClprEndpoint, type ClprEvmFacet } from "../helpers/role-handles.js";

const WRAP_AMOUNT = tokens(250);
const POOL = tokens(1000);
const UNLOCK_AMOUNT = tokens(300);
const BURN_AMOUNT = tokens(125);

/** Deploying one use case's contracts on both endpoints of a binding, and registering its tokens. */
const USE_CASE_SETUP_MS = SETUP_TIMEOUT_MS;
/** Deploying burn and mint on both endpoints of a pair: twice the contracts of one direction. */
const BURN_AND_MINT_SETUP_MS = 2 * SETUP_TIMEOUT_MS;

/** Burn and mint on one endpoint of a pair. */
interface BurnAndMintSide {
  token: string;
  mintBridge: string;
  burnBridge: string;
}

/** Burn and mint, by pair (its main channel's id), then by endpoint network: deployed once per run. */
const burnAndMintByPair = new Map<string, Promise<Record<string, BurnAndMintSide>>>();

/**
 * Burn and mint on both endpoints of the pair whose main channel is `channel`: on each, one token, a
 * mint bridge that maps its peer's token to its own, and a burn bridge that messages its peer's mint
 * bridge. Deployed the first time either direction asks; the other direction gets the same contracts.
 */
function burnAndMintOf(channel: Channel, one: ClprEvmFacet, other: ClprEvmFacet): Promise<Record<string, BurnAndMintSide>> {
  let deployed = burnAndMintByPair.get(channel.id);
  if (!deployed) {
    deployed = (async () => {
      const token: Record<string, Contract> = {};
      const mintBridge: Record<string, Contract> = {};
      const burnBridge: Record<string, Contract> = {};
      for (const side of [one, other]) {
        token[side.network] = await side.deployFixture("TestErc20", "TestErc20", ["Burnable Demo Token", "bDEMO"]);
        mintBridge[side.network] = await side.deployFixture("BurnAndMint", "MintTokenBridge", [side.serviceAddress]);
      }
      for (const [side, peer] of [[one, other], [other, one]] as const) {
        burnBridge[side.network] = await side.deployFixture("BurnAndMint", "BurnBridge", [
          side.serviceAddress,
          channel.id,
          channel.connectorId,
          addressBytes(await mintBridge[peer.network]!.getAddress()),
        ]);
      }
      for (const [side, peer] of [[one, other], [other, one]] as const) {
        await side.write(mintBridge[side.network]!, "registerToken", [
          await token[peer.network]!.getAddress(),
          await token[side.network]!.getAddress(),
        ]);
      }
      const sides: Record<string, BurnAndMintSide> = {};
      for (const side of [one, other]) {
        sides[side.network] = {
          token: await token[side.network]!.getAddress(),
          mintBridge: await mintBridge[side.network]!.getAddress(),
          burnBridge: await burnBridge[side.network]!.getAddress(),
        };
      }
      return sides;
    })();
    burnAndMintByPair.set(channel.id, deployed);
  }
  return deployed;
}

bindCases("clpr/token-bridges", (b) => {
  // Waits for messages between the binding's networks: as long as the slowest of them takes to deliver.
  const eventWaitMs = deliveryWaitMs(...Object.values(b.roles));
  const roundTripMs = roundTripTimeoutMs(...Object.values(b.roles));
  let dst: ClprEvmFacet;
  // A binding with a source: the pair's main channel.
  let src: ClprEvmFacet | undefined;
  let channel: Channel | undefined;

  beforeAll(async () => {
    const h = await loadRoleHandles<{ source?: ClprEndpoint; destination: ClprEndpoint }>(b);
    dst = b.facet<ClprEvmFacet>("destination", "evm");
    if (!h.source) return;
    src = b.facet<ClprEvmFacet>("source", "evm");
    channel = h.source.channel(h.destination);
  }, SETUP_TIMEOUT_MS);

  /** The source and the channel, for a case bound to both roles. */
  function directed(): { src: ClprEvmFacet; channel: Channel } {
    if (!src || !channel) throw new Error(`[token-bridges] ${b.label} binds no source`);
    return { src, channel };
  }

  /** A fresh source token: `supply` of it held by the sender, and approved to `bridge`. */
  async function sourceToken(symbol: string, supply: bigint, bridge: Contract): Promise<Contract> {
    const { src } = directed();
    const token = await src.deployFixture("TestErc20", "TestErc20", [symbol, symbol]);
    await src.write(token, "mint", [src.sender, supply]);
    await src.write(token, "approve", [await bridge.getAddress(), UNLIMITED]);
    return token;
  }

  /** Wait for the source bridge's ResponseObserved for `messageId`. */
  function replyTo(bridge: Contract, messageId: bigint, fromBlock: number) {
    return waitForContractEvent(bridge, "ResponseObserved", fromBlock, (log) => log.args.messageId === messageId, eventWaitMs);
  }

  // ─── Lock and wrap ──────────────────────────────────────────────────────────

  const lockAndWrap = once(async () => {
    const { src, channel } = directed();
    const mintBridge = await dst.deployFixture("LockAndWrap", "WrapMintBridge", [dst.serviceAddress]);
    const wrapped = await dst.deployFixture("TestErc20", "TestWrappedErc20", [
      "Wrapped Demo Token",
      "wDEMO",
      await mintBridge.getAddress(),
    ]);
    const lockBridge = await src.deployFixture("LockAndWrap", "WrapLockBridge", [
      src.serviceAddress,
      channel.id,
      channel.connectorId,
      addressBytes(await mintBridge.getAddress()),
    ]);
    const token = await sourceToken("DEMO", WRAP_AMOUNT * 4n, lockBridge);
    await dst.write(mintBridge, "registerToken", [await token.getAddress(), await wrapped.getAddress()]);
    return { mintBridge, wrapped, lockBridge, token };
  });

  b.case(
    "TB1",
    async () => {
      const { src } = directed();
      const { mintBridge, wrapped, lockBridge, token } = await lockAndWrap();
      const recipient = randomAddress();
      const tokenAddress = await token.getAddress();
      const bridgeAddress = await lockBridge.getAddress();
      const senderBefore = (await token.balanceOf(src.sender)) as bigint;
      const supplyBefore = (await wrapped.totalSupply()) as bigint;
      const sourceSupplyBefore = (await token.totalSupply()) as bigint;
      const dstFrom = await dst.nextBlock();
      const srcFrom = await src.nextBlock();

      const receipt = await src.write(lockBridge, "bridge", [tokenAddress, WRAP_AMOUNT, recipient]);
      const [locked] = logsOf(receipt, lockBridge, "TokensLocked");
      expect(locked, "WrapLockBridge must emit TokensLocked").toBeDefined();
      expect(sameAddress(String(locked!.args.token), tokenAddress)).toBe(true);
      expect(locked!.args.amount).toBe(WRAP_AMOUNT);
      expect(sameAddress(String(locked!.args.recipient), recipient)).toBe(true);
      const messageId = locked!.args.messageId as bigint;

      // Source: locked, not burned. A read can trail the receipt, so poll.
      await pollUntil(
        `escrow balance on ${src.network}`,
        () => token.balanceOf(bridgeAddress) as Promise<bigint>,
        (balance) => balance === WRAP_AMOUNT,
        eventWaitMs,
      );
      expect(await token.balanceOf(src.sender)).toBe(senderBefore - WRAP_AMOUNT);
      expect(await lockBridge.locked(tokenAddress)).toBe(WRAP_AMOUNT);
      expect(await token.totalSupply(), "locking must not change the source supply").toBe(sourceSupplyBefore);

      // Destination: a wrapped token is minted for the recipient.
      const minted = await waitForContractEvent(mintBridge, "TokensMinted", dstFrom, (log) =>
        sameAddress(String(log.args.recipient), recipient),
        eventWaitMs,
      );
      expect(sameAddress(String(minted.args.wrappedToken), await wrapped.getAddress())).toBe(true);
      expect(sameAddress(String(minted.args.sourceToken), tokenAddress)).toBe(true);
      expect(minted.args.amount).toBe(WRAP_AMOUNT);
      expect(await wrapped.balanceOf(recipient)).toBe(WRAP_AMOUNT);
      expect(await wrapped.totalSupply()).toBe(supplyBefore + WRAP_AMOUNT);

      const reply = await replyTo(lockBridge, messageId, srcFrom);
      expect(reply.args.status).toBe(ReplyStatus.SUCCESS);
    },
    USE_CASE_SETUP_MS + roundTripMs,
  );

  b.case(
    "TB2",
    async () => {
      const { src } = directed();
      const { wrapped, lockBridge } = await lockAndWrap();
      const unregistered = await sourceToken("NOWRAP", WRAP_AMOUNT * 4n, lockBridge);
      const recipient = randomAddress();
      const supplyBefore = (await wrapped.totalSupply()) as bigint;
      const srcFrom = await src.nextBlock();

      const receipt = await src.write(lockBridge, "bridge", [await unregistered.getAddress(), WRAP_AMOUNT, recipient]);
      const [locked] = logsOf(receipt, lockBridge, "TokensLocked");
      const messageId = locked!.args.messageId as bigint;

      const reply = await replyTo(lockBridge, messageId, srcFrom);
      expect(reply.args.status, "WrapMintBridge reverts NoWrappedToken, which CLPR reports as APPLICATION_ERROR").toBe(
        ReplyStatus.APPLICATION_ERROR,
      );
      expect(await wrapped.balanceOf(recipient)).toBe(0n);
      expect(await wrapped.totalSupply()).toBe(supplyBefore);
    },
    USE_CASE_SETUP_MS + SETUP_TIMEOUT_MS,
  );

  b.case(
    "TB3",
    async () => {
      // The wrap side alone: a mint bridge and its wrapped token, with a registered source token that
      // stands for one on a peer.
      const mintBridge = await dst.deployFixture("LockAndWrap", "WrapMintBridge", [dst.serviceAddress]);
      const wrapped = await dst.deployFixture("TestErc20", "TestWrappedErc20", [
        "Wrapped Demo Token",
        "wDEMO",
        await mintBridge.getAddress(),
      ]);
      const registered = randomAddress();
      await dst.write(mintBridge, "registerToken", [registered, await wrapped.getAddress()]);
      const recipient = randomAddress();
      const unknownToken = randomAddress();
      // No channel is bound: the mint bridge doesn't check the one a delivery names.
      const channelId = unusedChannelId();
      const deliver = (sourceToken: string) =>
        callAsService(dst, mintBridge, "onClprMessage", [channelId, "0x", transferPayload(sourceToken, WRAP_AMOUNT, recipient)]);

      const missing = await revertOf(deliver(unknownToken));
      expect(missing.name).toBe("NoWrappedToken");
      expect(sameAddress(String(missing.args?.[0]), unknownToken)).toBe(true);

      expect(await deliver(registered), "a registered token is accepted").toBe("0x");

      const direct = await revertOf(
        mintBridge.getFunction("onClprMessage").staticCall(channelId, "0x", transferPayload(registered, WRAP_AMOUNT, recipient)),
      );
      expect(direct.name).toBe("NotClprService");

      const notBridge = await revertOf(wrapped.getFunction("mint").staticCall(recipient, 1n));
      expect(notBridge.name).toBe("NotBridge");
    },
    SETUP_TIMEOUT_MS,
  );

  // ─── Lock and unlock ────────────────────────────────────────────────────────

  const lockAndUnlock = once(async () => {
    const { src, channel } = directed();
    const unlockBridge = await dst.deployFixture("LockAndUnlock", "PoolUnlockBridge", [dst.serviceAddress]);
    const tokenB = await dst.deployFixture("TestErc20", "TestErc20", ["Pool Token", "pDEMO"]);
    const lockBridge = await src.deployFixture("LockAndUnlock", "PoolLockBridge", [
      src.serviceAddress,
      channel.id,
      channel.connectorId,
      addressBytes(await unlockBridge.getAddress()),
    ]);
    const tokenA = await sourceToken("CANON", POOL * 5n, lockBridge);
    await dst.write(unlockBridge, "registerToken", [await tokenA.getAddress(), await tokenB.getAddress()]);
    await dst.write(tokenB, "mint", [dst.sender, POOL]);
    await dst.write(tokenB, "approve", [await unlockBridge.getAddress(), UNLIMITED]);
    await dst.write(unlockBridge, "depositToPool", [await tokenB.getAddress(), POOL]);
    // tokenA is the canonical token on the source; tokenB the pool's token on the destination.
    return { unlockBridge, tokenB, lockBridge, tokenA };
  });

  /** Bridge `amount` of `token` to `recipient` through the pool lock bridge: the source's reply status. */
  async function bridgeAndAwaitReply(lockBridge: Contract, token: Contract, amount: bigint, recipient: string): Promise<bigint> {
    const { src } = directed();
    const srcFrom = await src.nextBlock();
    const receipt = await src.write(lockBridge, "bridge", [await token.getAddress(), amount, recipient]);
    const [locked] = logsOf(receipt, lockBridge, "TokensLocked");
    expect(locked, "PoolLockBridge must emit TokensLocked").toBeDefined();
    const reply = await replyTo(lockBridge, locked!.args.messageId as bigint, srcFrom);
    return reply.args.status as bigint;
  }

  b.case(
    "TB4",
    async () => {
      const { src } = directed();
      const { unlockBridge, tokenB, lockBridge, tokenA } = await lockAndUnlock();
      const recipient = randomAddress();
      const tokenAAddress = await tokenA.getAddress();
      const tokenBAddress = await tokenB.getAddress();
      const lockBridgeAddress = await lockBridge.getAddress();
      const poolBefore = (await unlockBridge.poolBalance(tokenBAddress)) as bigint;
      expect(poolBefore, "the pool holds what setup deposited").toBe(POOL);
      const dstFrom = await dst.nextBlock();
      const srcFrom = await src.nextBlock();

      const receipt = await src.write(lockBridge, "bridge", [tokenAAddress, UNLOCK_AMOUNT, recipient]);
      const [locked] = logsOf(receipt, lockBridge, "TokensLocked");
      expect(locked, "PoolLockBridge must emit TokensLocked").toBeDefined();
      const messageId = locked!.args.messageId as bigint;

      const unlocked = await waitForContractEvent(unlockBridge, "TokensUnlocked", dstFrom, (log) =>
        sameAddress(String(log.args.recipient), recipient),
        eventWaitMs,
      );
      expect(sameAddress(String(unlocked.args.destToken), tokenBAddress)).toBe(true);
      expect(sameAddress(String(unlocked.args.sourceToken), tokenAAddress)).toBe(true);
      expect(unlocked.args.amount).toBe(UNLOCK_AMOUNT);

      expect(await tokenB.balanceOf(recipient)).toBe(UNLOCK_AMOUNT);
      expect(await unlockBridge.poolBalance(tokenBAddress)).toBe(poolBefore - UNLOCK_AMOUNT);
      expect(await tokenB.balanceOf(await unlockBridge.getAddress()), "the pool holds what it accounts for").toBe(
        poolBefore - UNLOCK_AMOUNT,
      );

      const reply = await replyTo(lockBridge, messageId, srcFrom);
      expect(reply.args.status).toBe(ReplyStatus.SUCCESS);

      // Source: escrowed. A read can trail the receipt, so poll.
      await pollUntil(
        `escrow balance on ${src.network}`,
        () => tokenA.balanceOf(lockBridgeAddress) as Promise<bigint>,
        (balance) => balance === UNLOCK_AMOUNT,
        eventWaitMs,
      );
      expect(await lockBridge.locked(tokenAAddress)).toBe(UNLOCK_AMOUNT);
    },
    USE_CASE_SETUP_MS + roundTripMs,
  );

  b.case(
    "TB5",
    async () => {
      const { unlockBridge, tokenB, lockBridge, tokenA } = await lockAndUnlock();
      const tokenBAddress = await tokenB.getAddress();
      const available = (await unlockBridge.poolBalance(tokenBAddress)) as bigint;
      const requested = available + 1n;
      const recipient = randomAddress();

      const status = await bridgeAndAwaitReply(lockBridge, tokenA, requested, recipient);

      expect(status, "PoolUnlockBridge reverts InsufficientPool, which CLPR reports as APPLICATION_ERROR").toBe(
        ReplyStatus.APPLICATION_ERROR,
      );
      expect(await tokenB.balanceOf(recipient)).toBe(0n);
      expect(await unlockBridge.poolBalance(tokenBAddress)).toBe(available);

      const revert = await revertOf(
        callAsService(dst, unlockBridge, "onClprMessage", [
          directed().channel.id,
          "0x",
          transferPayload(await tokenA.getAddress(), requested, recipient),
        ]),
      );
      expect(revert.name).toBe("InsufficientPool");
      expect(sameAddress(String(revert.args?.[0]), tokenBAddress)).toBe(true);
      expect(revert.args?.[1]).toBe(available);
      expect(revert.args?.[2]).toBe(requested);
    },
    USE_CASE_SETUP_MS + roundTripMs,
  );

  b.case(
    "TB6",
    async () => {
      const { unlockBridge, tokenB, lockBridge } = await lockAndUnlock();
      const tokenBAddress = await tokenB.getAddress();
      const unregistered = await sourceToken("NOUNLOCK", POOL * 5n, lockBridge);
      const unregisteredAddress = await unregistered.getAddress();
      const available = (await unlockBridge.poolBalance(tokenBAddress)) as bigint;
      const recipient = randomAddress();

      const status = await bridgeAndAwaitReply(lockBridge, unregistered, UNLOCK_AMOUNT, recipient);

      expect(status, "PoolUnlockBridge reverts NoUnlockableToken, which CLPR reports as APPLICATION_ERROR").toBe(
        ReplyStatus.APPLICATION_ERROR,
      );
      expect(await tokenB.balanceOf(recipient)).toBe(0n);
      expect(await unlockBridge.poolBalance(tokenBAddress)).toBe(available);

      const revert = await revertOf(
        callAsService(dst, unlockBridge, "onClprMessage", [
          directed().channel.id,
          "0x",
          transferPayload(unregisteredAddress, UNLOCK_AMOUNT, recipient),
        ]),
      );
      expect(revert.name).toBe("NoUnlockableToken");
      expect(sameAddress(String(revert.args?.[0]), unregisteredAddress)).toBe(true);
    },
    USE_CASE_SETUP_MS + SETUP_TIMEOUT_MS,
  );

  b.case(
    "TB7",
    async () => {
      // The pool side alone: a pool bridge of the case's own, and its token.
      const unlockBridge = await dst.deployFixture("LockAndUnlock", "PoolUnlockBridge", [dst.serviceAddress]);
      const tokenB = await dst.deployFixture("TestErc20", "TestErc20", ["Pool Token", "pDEMO"]);
      const tokenBAddress = await tokenB.getAddress();
      const extra = tokens(50);
      await dst.write(tokenB, "mint", [dst.sender, extra]);
      await dst.write(tokenB, "approve", [await unlockBridge.getAddress(), UNLIMITED]);
      const poolBefore = (await unlockBridge.poolBalance(tokenBAddress)) as bigint;

      const receipt = await dst.write(unlockBridge, "depositToPool", [tokenBAddress, extra]);
      const [deposited] = logsOf(receipt, unlockBridge, "PoolDeposited");
      expect(deposited!.args.amount).toBe(extra);
      expect(await unlockBridge.poolBalance(tokenBAddress)).toBe(poolBefore + extra);

      const stranger = randomAddress();
      const notOwner = await revertOf(callFrom(dst, stranger, unlockBridge, "registerToken", [randomAddress(), randomAddress()]));
      expect(notOwner.name).toBe("NotOwner");
      expect(sameAddress(String(notOwner.args?.[0]), stranger)).toBe(true);
    },
    SETUP_TIMEOUT_MS,
  );

  // ─── Burn and mint ──────────────────────────────────────────────────────────

  /** Burn and mint on this binding's source and destination, attached to the track's signers. */
  const burnAndMint = once(async () => {
    const { src, channel } = directed();
    const sides = await burnAndMintOf(channel, src, dst);
    const on = (facet: ClprEvmFacet) => {
      const side = sides[facet.network]!;
      return {
        token: facet.at(side.token, fixtureAbi("TestErc20")),
        mintBridge: facet.at(side.mintBridge, fixtureAbi("BurnAndMint", "MintTokenBridge")),
        burnBridge: facet.at(side.burnBridge, fixtureAbi("BurnAndMint", "BurnBridge")),
      };
    };
    return { source: on(src), destination: on(dst) };
  });

  /** Wait until `token`'s supply is `expected`: a read can trail the receipt that changed it. */
  async function supplyIs(token: Contract, expected: bigint): Promise<void> {
    await pollUntil(`totalSupply == ${expected}`, () => token.totalSupply() as Promise<bigint>, (supply) => supply === expected, eventWaitMs);
  }

  /** Give the sender `amount` of `token` on the source, and approve the burn bridge for it. */
  async function fundBurn(token: Contract, amount: bigint, burnBridge: Contract): Promise<void> {
    const { src } = directed();
    await src.write(token, "mint", [src.sender, amount]);
    await src.write(token, "approve", [await burnBridge.getAddress(), UNLIMITED]);
  }

  b.case(
    "TB8",
    async () => {
      const { src } = directed();
      const { source, destination } = await burnAndMint();
      const recipient = randomAddress();
      const srcBefore = ((await source.token.totalSupply()) as bigint) + BURN_AMOUNT; // after the mint below
      await fundBurn(source.token, BURN_AMOUNT, source.burnBridge);
      await supplyIs(source.token, srcBefore);

      const dstBefore = (await destination.token.totalSupply()) as bigint;
      const holderBefore = (await source.token.balanceOf(src.sender)) as bigint;
      const dstFrom = await dst.nextBlock();
      const srcFrom = await src.nextBlock();

      const receipt = await src.write(source.burnBridge, "bridge", [await source.token.getAddress(), BURN_AMOUNT, recipient]);
      const [burned] = logsOf(receipt, source.burnBridge, "TokensBurned");
      expect(burned, "BurnBridge must emit TokensBurned").toBeDefined();
      expect(burned!.args.amount).toBe(BURN_AMOUNT);
      expect(sameAddress(String(burned!.args.recipient), recipient)).toBe(true);
      const messageId = burned!.args.messageId as bigint;

      const minted = await waitForContractEvent(destination.mintBridge, "TokensMinted", dstFrom, (log) =>
        sameAddress(String(log.args.recipient), recipient),
        eventWaitMs,
      );
      expect(sameAddress(String(minted.args.mintableToken), await destination.token.getAddress())).toBe(true);
      expect(minted.args.amount).toBe(BURN_AMOUNT);

      await supplyIs(source.token, srcBefore - BURN_AMOUNT);
      await supplyIs(destination.token, dstBefore + BURN_AMOUNT);
      expect(await source.token.balanceOf(src.sender)).toBe(holderBefore - BURN_AMOUNT);
      expect(await source.token.balanceOf(await source.burnBridge.getAddress()), "the bridge keeps nothing").toBe(0n);
      expect(await destination.token.balanceOf(recipient)).toBe(BURN_AMOUNT);
      expect(
        ((await source.token.totalSupply()) as bigint) + ((await destination.token.totalSupply()) as bigint),
        "combined supply is unchanged",
      ).toBe(srcBefore + dstBefore);

      const reply = await replyTo(source.burnBridge, messageId, srcFrom);
      expect(reply.args.status).toBe(ReplyStatus.SUCCESS);
    },
    BURN_AND_MINT_SETUP_MS + roundTripMs + SETUP_TIMEOUT_MS / 2,
  );

  b.case(
    "TB9",
    async () => {
      const { src } = directed();
      const { source, destination } = await burnAndMint();
      const unmapped = await src.deployFixture("TestErc20", "TestErc20", ["Unmapped", "UNMAP"]);
      const unmappedAddress = await unmapped.getAddress();
      await fundBurn(unmapped, BURN_AMOUNT, source.burnBridge);
      const recipient = randomAddress();
      const dstBefore = (await destination.token.totalSupply()) as bigint;
      const srcFrom = await src.nextBlock();

      const receipt = await src.write(source.burnBridge, "bridge", [unmappedAddress, BURN_AMOUNT, recipient]);
      const [burned] = logsOf(receipt, source.burnBridge, "TokensBurned");
      const messageId = burned!.args.messageId as bigint;

      const reply = await replyTo(source.burnBridge, messageId, srcFrom);
      expect(reply.args.status, "MintTokenBridge reverts NoMintableToken, which CLPR reports as APPLICATION_ERROR").toBe(
        ReplyStatus.APPLICATION_ERROR,
      );
      expect(await destination.token.balanceOf(recipient)).toBe(0n);
      expect(await destination.token.totalSupply()).toBe(dstBefore);

      // The revert by name, where the destination is the Solidity ClprService a call can be made as.
      if (b.provides("clpr-service:solidity", "destination")) {
        const revert = await revertOf(
          callAsService(dst, destination.mintBridge, "onClprMessage", [
            directed().channel.id,
            "0x",
            transferPayload(unmappedAddress, BURN_AMOUNT, recipient),
          ]),
        );
        expect(revert.name).toBe("NoMintableToken");
        expect(sameAddress(String(revert.args?.[0]), unmappedAddress)).toBe(true);
      }
    },
    BURN_AND_MINT_SETUP_MS + roundTripMs + SETUP_TIMEOUT_MS / 2,
  );
});
