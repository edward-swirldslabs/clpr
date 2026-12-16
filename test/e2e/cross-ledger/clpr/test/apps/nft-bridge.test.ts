/**
 * CLPR NFT bridge (docs/test-catalog/clpr/apps/nft-bridge.md): LockNFTBridge on the source escrows an
 * ERC-721 and messages MintNFTBridge on the destination, which mints the registered wrapped NFT with the
 * same token id. LockNFTBridge also releases an escrowed NFT when it is delivered a message naming it,
 * which is the demo's way back. Each binding deploys its own bridges and collections
 * (fixtures/contracts/src/{NftBridge,TestErc721}.sol) on the pair's main channel.
 */

import { beforeAll, expect } from "vitest";
import { bindCases } from "#shared/catalog/runtime.js";
import {
  deliveryWaitMs,
  roundTripTimeoutMs,
  ReplyStatus,
  SETUP_TIMEOUT_MS,
  TX_CONFIRM_OVERHEAD_MS,
  addressBytes,
  logsOf,
  pollUntil,
  randomAddress,
  revertOf,
  sameAddress,
  waitForContractEvent,
} from "../helpers/app-harness.js";
import { ZERO_ADDRESS, callAsService, transferPayload, type Contract, type EventLog } from "../helpers/apps.js";
import { loadRoleHandles, type Channel, type ClprEndpoint, type ClprEvmFacet } from "../helpers/role-handles.js";

const FILE = "NftBridge";

let nextId = BigInt(Date.now()) * 1000n;
const newTokenId = (): bigint => nextId++;

bindCases("clpr/nft-bridge", (b) => {
  // Waits for messages between the binding's networks: as long as the slowest of them takes to deliver.
  const eventWaitMs = deliveryWaitMs(...Object.values(b.roles));
  const roundTripMs = roundTripTimeoutMs(...Object.values(b.roles));
  let src: ClprEvmFacet;
  let dst: ClprEvmFacet;
  let channel: Channel;
  let nft: Contract;
  let lockBridge: Contract;
  let mintBridge: Contract;
  let wrapped: Contract;

  beforeAll(async () => {
    const h = await loadRoleHandles<{ source: ClprEndpoint; destination: ClprEndpoint }>(b);
    src = b.facet<ClprEvmFacet>("source", "evm");
    dst = b.facet<ClprEvmFacet>("destination", "evm");
    channel = h.source.channel(h.destination);
    mintBridge = await dst.deployFixture(FILE, "MintNFTBridge", [dst.serviceAddress]);
    wrapped = await dst.deployFixture("TestErc721", "TestWrappedErc721", ["Wrapped NFT", "wNFT", await mintBridge.getAddress()]);
    nft = await src.deployFixture("TestErc721", "TestErc721", ["Test NFT", "TNFT"]);
    lockBridge = await src.deployFixture(FILE, "LockNFTBridge", [
      src.serviceAddress,
      channel.id,
      channel.connectorId,
      addressBytes(await mintBridge.getAddress()),
    ]);
    await dst.write(mintBridge, "registerNFT", [await nft.getAddress(), await wrapped.getAddress()]);
  }, SETUP_TIMEOUT_MS);

  /** Mint `tokenId` of `collection` to the sender, approve it to the lock bridge, and bridge it. */
  async function bridgeNft(collection: Contract, tokenId: bigint, recipient: string): Promise<{ reply: () => Promise<EventLog> }> {
    await src.write(collection, "mint", [src.sender, tokenId]);
    await src.write(collection, "approve", [await lockBridge.getAddress(), tokenId]);
    const srcFrom = await src.nextBlock();
    const receipt = await src.write(lockBridge, "bridge", [await collection.getAddress(), tokenId, recipient]);
    const [bridged] = logsOf(receipt, lockBridge, "NFTBridged");
    expect(bridged, "LockNFTBridge must emit NFTBridged").toBeDefined();
    expect(bridged!.args.tokenId).toBe(tokenId);
    const messageId = bridged!.args.messageId as bigint;
    const reply = () => waitForContractEvent(lockBridge, "ResponseObserved", srcFrom, (log) => log.args.messageId === messageId, eventWaitMs);
    return { reply };
  }

  /** Wait until the source collection's `ownerOf(tokenId)` is `owner`: a read can trail the receipt. */
  function ownedOnSource(label: string, tokenId: bigint, owner: string): Promise<string> {
    return pollUntil(
      `${label} on ${src.network}`,
      () => nft.ownerOf(tokenId) as Promise<string>,
      (current) => sameAddress(current, owner),
      eventWaitMs,
    );
  }

  b.case(
    "NB1",
    async () => {
      const tokenId = newTokenId();
      const recipient = randomAddress();
      const nftAddress = await nft.getAddress();
      const dstFrom = await dst.nextBlock();

      const { reply } = await bridgeNft(nft, tokenId, recipient);

      const minted = await waitForContractEvent(mintBridge, "NFTMinted", dstFrom, (log) => log.args.tokenId === tokenId, eventWaitMs);
      expect(sameAddress(String(minted.args.recipient), recipient)).toBe(true);
      expect(sameAddress(String(minted.args.wrappedNFT), await wrapped.getAddress())).toBe(true);
      expect(sameAddress(String(minted.args.sourceNFT), nftAddress)).toBe(true);
      expect(sameAddress(String(await wrapped.ownerOf(tokenId)), recipient), "wrapped NFT owner on the destination").toBe(true);

      // Source: escrowed in the bridge, recorded against the original owner.
      await ownedOnSource("NFT owner", tokenId, await lockBridge.getAddress());
      expect(sameAddress(String(await lockBridge.lockedBy(nftAddress, tokenId)), src.sender)).toBe(true);

      expect((await reply()).args.status).toBe(ReplyStatus.SUCCESS);
    },
    roundTripMs,
  );

  b.case(
    "NB2",
    async () => {
      const unregistered = await src.deployFixture("TestErc721", "TestErc721", ["Unregistered NFT", "UNFT"]);
      const unregisteredAddress = await unregistered.getAddress();
      const tokenId = newTokenId();
      const recipient = randomAddress();

      const { reply } = await bridgeNft(unregistered, tokenId, recipient);

      expect((await reply()).args.status, "MintNFTBridge reverts NoWrappedNFT, which CLPR reports as APPLICATION_ERROR").toBe(
        ReplyStatus.APPLICATION_ERROR,
      );
      const missing = await revertOf(wrapped.ownerOf.staticCall(tokenId));
      expect(missing.args?.[0], "no wrapped NFT may exist for the rejected tokenId").toBe("nonexistent token");

      const revert = await revertOf(
        callAsService(dst, mintBridge, "onClprMessage", [channel.id, "0x", transferPayload(unregisteredAddress, tokenId, recipient)]),
      );
      expect(revert.name).toBe("NoWrappedNFT");
      expect(sameAddress(String(revert.args?.[0]), unregisteredAddress)).toBe(true);
    },
    SETUP_TIMEOUT_MS,
  );

  b.case(
    "NB3",
    async () => {
      const tokenId = newTokenId();
      const nftAddress = await nft.getAddress();
      const lockBridgeAddress = await lockBridge.getAddress();
      const holder = randomAddress();
      const releaseTo = randomAddress();

      const { reply } = await bridgeNft(nft, tokenId, holder);
      expect((await reply()).args.status).toBe(ReplyStatus.SUCCESS);
      await ownedOnSource("NFT escrowed", tokenId, lockBridgeAddress);

      // The demo has no burn-and-return sender on the destination, so the unlock message is sent from a
      // PingPong application of the case's own, which nothing else sends from: LockNFTBridge checks only
      // that the CLPR service delivered it.
      const unlocker = await dst.deployFixture("PingPong", "PingPong", [dst.serviceAddress]);
      const dstFrom = await dst.nextBlock();
      const srcFrom = await src.nextBlock();
      await dst.write(unlocker, "serve", [
        channel.id,
        channel.connectorId,
        addressBytes(lockBridgeAddress),
        transferPayload(nftAddress, tokenId, releaseTo),
      ]);

      const unlocked = await waitForContractEvent(
        lockBridge,
        "NFTUnlocked",
        srcFrom,
        (log) => log.args.tokenId === tokenId,
        2 * eventWaitMs,
      );
      expect(sameAddress(String(unlocked.args.recipient), releaseTo)).toBe(true);
      const answer = await waitForContractEvent(unlocker, "ResponseReceived", dstFrom, (log) => log.args.connectionId === channel.id, eventWaitMs);
      expect(answer.args.status).toBe(ReplyStatus.SUCCESS);

      await ownedOnSource("NFT owner after unlock", tokenId, releaseTo);
      expect(await lockBridge.lockedBy(nftAddress, tokenId), "the lock record is cleared").toBe(ZERO_ADDRESS);
    },
    TX_CONFIRM_OVERHEAD_MS + 2 * roundTripMs,
  );
});
