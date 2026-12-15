/**
 * CLPR failure replies (docs/test-catalog/clpr/failure/failure-cases.md): what CLPR does with a
 * message it can't deliver as asked, and an application's refusal of a delivery its CLPR service
 * didn't make. Each case deploys the applications it sends from or to (helpers/failure-apps.ts), and
 * sends on the bound pair's main channel through its connector, or through one nobody registered.
 */

import { beforeAll, expect } from "vitest";
import { bindCases } from "#shared/catalog/runtime.js";
import {
  addressBytes,
  deliveryWaitMs,
  SETUP_TIMEOUT_MS,
  TX_CONFIRM_OVERHEAD_MS,
  sameAddress,
  utf8Hex,
} from "../helpers/app-harness.js";
import {
  forgeOnClprMessage,
  oneWayReceiver,
  outcomeOf,
  randomId,
  randomTarget,
  ReplyStatus,
  revertingApp,
  sendingApp,
} from "../helpers/failure-apps.js";
import { loadRoleHandles, type ClprEndpoint, type ClprEvmFacet } from "../helpers/role-handles.js";

bindCases("clpr/failure-cases", (b) => {
  // A reply between the binding's networks takes as long as the slowest of them takes to deliver.
  const replyWaitMs = deliveryWaitMs(...Object.values(b.roles));
  /** A send, then the reply to it. */
  const sendAndReplyMs = TX_CONFIRM_OVERHEAD_MS + replyWaitMs;
  let h: { source: ClprEndpoint; destination: ClprEndpoint };
  /** The pair's main channel. */
  const channel = () => h.source.channel(h.destination);

  beforeAll(async () => {
    h = await loadRoleHandles(b);
  }, SETUP_TIMEOUT_MS);

  b.case(
    "FC1",
    async () => {
      const src = b.facet<ClprEvmFacet>("source", "evm");
      const { id } = channel();
      const unknownConnector = randomId();
      const target = randomTarget();

      // ClprService checks the connector before it queues anything: a static call shows the refusal
      // without changing state.
      const probe = await outcomeOf(src.clprService().sendMessage.staticCall(id, unknownConnector, target, "0x"));
      if (probe.reverted) {
        expect(probe.name, "the send must be refused for its connector").toMatch(/ConnectorNotFound/i);
        return;
      }

      // The service queued it instead: the destination must answer CONNECTOR_NOT_FOUND, to an
      // application that can receive the reply.
      const app = await sendingApp(src);
      const sent = await app.send(id, unknownConnector, target, "0x");
      expect(await sent.replyStatus(replyWaitMs)).toBe(ReplyStatus.CONNECTOR_NOT_FOUND);
    },
    // The probe, else a deploy, then a send and its reply.
    SETUP_TIMEOUT_MS + sendAndReplyMs,
  );

  b.case(
    "FC3",
    async () => {
      const src = b.facet<ClprEvmFacet>("source", "evm");
      const dst = b.facet<ClprEvmFacet>("destination", "evm");
      const { id, connectorId } = channel();
      const [app, target] = await Promise.all([sendingApp(src), revertingApp(dst)]);

      // A live round trip: if the relays can't carry the message and its reply, this times out.
      const sent = await app.send(id, connectorId, addressBytes(target), utf8Hex("ping"));
      expect(await sent.replyStatus(replyWaitMs), "the reverting application's reply").toBe(ReplyStatus.APPLICATION_ERROR);
    },
    // Deploying both applications, then a send and its reply.
    SETUP_TIMEOUT_MS + sendAndReplyMs,
  );

  b.case("FC4", () => {
    // Closing the shared channel would end it for every other suite: this only checks the interface.
    const fragment = b.facet<ClprEvmFacet>("ledger", "evm").clprService().interface.getFunction("deleteChannel");
    expect(fragment?.name).toBe("deleteChannel");
    expect(fragment?.inputs.map((input) => input.type)).toEqual(["bytes32"]);
  });

  b.case(
    "FC5",
    async () => {
      const dst = b.facet<ClprEvmFacet>("destination", "evm");
      const receiver = await oneWayReceiver(dst);
      const before = (await receiver.messageCount()) as bigint;

      // The receiver checks its caller before it reads the arguments, so the channel ID is any 32 bytes.
      const forged = await forgeOnClprMessage(dst, receiver, [randomId(), "0x", utf8Hex("one-way forged")]);
      if (forged.kind === "call") {
        expect(forged.outcome).toMatchObject({ reverted: true, name: "NotClprService" });
        const caller = forged.outcome.reverted ? String(forged.outcome.args?.[0]) : "";
        expect(sameAddress(caller, dst.sender), `NotClprService names the caller, ${dst.sender}`).toBe(true);
      } else {
        expect(forged.status, "the forged call must be mined as failed").toBe(0);
      }
      expect(await receiver.messageCount()).toBe(before);
    },
    // Deploying the receiver, then one call.
    SETUP_TIMEOUT_MS + TX_CONFIRM_OVERHEAD_MS,
  );
});
