/** The tagged compact-verifier lane, including the exact source bytes on both sync directions. */
import { afterAll, beforeAll, expect } from "vitest";
import { ethers } from "ethers";
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { bindCases } from "#shared/catalog/runtime.js";
import { requireEnv } from "#shared/chains.js";
import { hieroBootstrapAnchorKey, hieroProofSigningKey } from "#shared/hiero-v2-proof.js";
import { loadRoleHandles, type ClprEndpoint, type ClprEvmFacet } from "../helpers/role-handles.js";
import { observedRelay, relaysAt, startHieroProofCapture, uniqueRelays } from "../helpers/hiero-proof-capture.js";
import { relaysOfLedger } from "../helpers/relay-service.js";
import { bytesFields } from "../helpers/hiero-proof-observer.js";

bindCases("clpr/hiero-compact-proof", (b) => {
  let source: ClprEndpoint;
  let destination: ClprEndpoint;
  let evm: ClprEvmFacet;
  let channelId: string;
  let anchor: string;
  let anchorId: string;
  let capture: Awaited<ReturnType<typeof startHieroProofCapture>> | undefined;

  const assertAnchor = async () => {
    const channel = await evm.clprService().getChannel.staticCall(channelId);
    // The anchor starts with keccak256(hintsVk); a caching HieroVerifier keeps its own words after it.
    expect(ethers.getBytes(channel.trustAnchor).length % 32).toBe(0);
    expect(ethers.getBytes(channel.trustAnchorId)).toHaveLength(33);
    expect(ethers.dataSlice(channel.trustAnchor, 0, 32).toLowerCase()).toBe(anchor);
    expect(channel.trustAnchorId.toLowerCase()).toBe(anchorId);
  };

  beforeAll(async () => {
    ({ source, destination } = await loadRoleHandles<{ source: ClprEndpoint; destination: ClprEndpoint }>(b));
    evm = b.facet("destination", "evm") as ClprEvmFacet;
    channelId = destination.channel(source).id;
    // Recorded from the config proof passed to createChannel, not a later signed block.
    anchor = requireEnv(hieroBootstrapAnchorKey(channelId)).toLowerCase();
    anchorId = `0x01${anchor.slice(2)}`;
  });

  afterAll(async () => { await capture?.close(); }, 60_000);

  b.case("HC1", assertAnchor);

  b.case("HC2", async () => {
    await assertAnchor();
    // The source's node sends to whichever relay the destination's manifest lists, and every relay serving the
    // destination discovers this channel and fetches from the source: observe them all, listed or not.
    const manifest = await evm.clprService().getEndpointManifest.staticCall();
    const serving = relaysOfLedger(destination.network);
    const relays = uniqueRelays(
      relaysAt([...manifest.endpoints].map((e) => ({ ipAddress: String(e.ipAddress), port: Number(e.port) }))),
      serving.map(observedRelay),
    );
    // submitBundle is permissionless, so name each submitter: a bundle from outside the capture fails as that.
    const observedSigners = new Set(serving.map((r) => ethers.computeAddress(requireEnv(r.signingKeyKey)).toLowerCase()));
    capture = await startHieroProofCapture(relays, source.network);
    const pp = await source.pingPong(destination);
    const fromBlock = await evm.nextBlock();
    // Both round trips must land; each necessarily includes a Hiero -> EVM submission.
    for (const [sender, receiver] of [[pp.local, pp.remote], [pp.remote, pp.local]]) {
      const ping = `COMPACT:${b.tag}:${sender.network}:${Date.now()}`;
      const pong = await receiver.replyTo(ping);
      const sent = await sender.send(receiver, ping);
      expect(await sent.delivered()).toEqual({ channelId, payload: ping });
      expect(await sent.reply()).toEqual({ channelId, status: "SUCCESS", payload: pong });
    }
    const observed = capture.read().filter((r) => r.channelId === channelId);
    const incoming = observed.filter((r) => r.fromHiero && r.proofBytes).map((r) => r.proofBytes!);
    const requests = observed.filter((r) => !r.fromHiero && r.trustAnchorId !== undefined);
    expect(incoming.length, "capture actual Hiero response bundles").toBeGreaterThan(0);
    expect(requests.length, "capture actual relay requests").toBeGreaterThan(0);
    for (const request of requests) expect(request.trustAnchorId, "echo all 33 stored bytes").toBe(anchorId);

    const service = evm.clprService();
    const submissions: { txHash: string; proofBytes: string }[] = [];
    const head = await evm.client.provider.getBlockNumber();
    for (let number = fromBlock; number <= head; number++) {
      const block = await evm.client.provider.getBlock(number);
      if (!block) throw new Error(`Missing EVM block ${number}`);
      for (const hash of block.transactions) {
        const tx = await evm.client.provider.getTransaction(hash);
        if (tx?.to?.toLowerCase() !== evm.serviceAddress.toLowerCase()) continue;
        const call = service.interface.parseTransaction({ data: tx.data, value: tx.value });
        if (call?.name !== "submitBundle" || String(call.args[0]).toLowerCase() !== channelId) continue;
        const receipt = await evm.client.provider.getTransactionReceipt(hash);
        if (receipt?.status !== 1) continue;
        const proof = String(call.args[1]).toLowerCase();
        expect(observedSigners, `${hash}: submitted by ${tx.from}, which no observed relay signs with`).toContain(tx.from.toLowerCase());
        expect(incoming, `${hash}: mined proof must equal an observed source bundle byte for byte`).toContain(proof);
        const bytes = ethers.getBytes(proof);
        expect([...bytes.slice(0, 2)]).toEqual([0x08, 0x01]);
        expect(ethers.keccak256(hieroProofSigningKey(bytes)), "stable single-node signer").toBe(anchor);
        expect(bytesFields(bytes).has(3), "baseline must need no provenance chain").toBe(false);
        submissions.push({ txHash: hash, proofBytes: proof });
      }
    }
    expect(submissions.length, "both round trips must have successful Hiero-origin deliveries").toBeGreaterThanOrEqual(2);
    await assertAnchor();
    writeFileSync(resolve(capture.directory, "verification.json"), JSON.stringify({
      channelId, anchor, anchorId, requestCount: requests.length, sourceBundleCount: incoming.length, submissions,
    }, null, 2));
    console.log(`[hiero-compact-proof] ${requests.length} tagged requests; ${submissions.length} successful submitBundle payloads exactly match Hiero's wire bytes`);
  }, 600_000);
});
