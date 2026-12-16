/**
 * CLPR message coverage on a Hiero node, from its block stream.
 *
 * A `clprSubmitBundle` carries an opaque, verifier-specific payload, so the
 * bundle itself is never decoded. What the node did with it is in its state
 * changes and children:
 *
 *   CLPR_CHANNELS map_update (ClprChannel)       received_message_id moves by
 *                                                the number of messages taken in;
 *                                                status changes are transitions
 *   CLPR_MESSAGE_QUEUE map_update (ClprMessageValue)
 *                                                a message this ledger queued for
 *                                                the peer: DATA, REPLY (with the
 *                                                status of the inbound DATA it
 *                                                answers), CONTROL, ...
 *   CLPR_MESSAGE_QUEUE map_delete                a queued message the peer acked
 *   child transactions                           the dispatches: verifyBundle,
 *                                                onClprMessage / onClprResponse on
 *                                                hiero1
 *
 * Every inbound DATA message produces exactly one queued REPLY, so a bundle's
 * inbound DATA count is its queued-reply count and the rest of its
 * received-id delta are inbound REPLYs. A bundle whose replies mix SUCCESS
 * with another status is a partial failure.
 */
import protobuf from "protobufjs";
import type { Attributor } from "./attribute.js";
import { indexByTime, topLevel, type TxUnit, type UnitStream } from "./blocks.js";
import { addHit, type Hits } from "./model.js";
import { type Schema, T } from "./proto-schema.js";
import { asBytes, asList, asMessage, asNumber, decodeMessage, type Decoded, type DecodeOptions, oneofArm } from "./wire-decode.js";

const CLPR_PKG = "com.hedera.hapi.node.state.clpr";

/** Selectors a bundle's child contract calls carry on hiero1. */
export const CLPR_DISPATCH_SELECTORS: Record<string, string> = {
  "0fa8e7e7": "verifyBundle",
  "2ab00809": "onClprMessage",
  "3b74550e": "onClprResponse",
};

export interface ClprCoverage {
  surface: { payloadArms: string[]; replyStatuses: string[]; channelStatuses: string[] };
  bundles: {
    total: number;
    byStatus: Record<string, number>;
    /** Messages taken in per bundle: "0", "1" or "N" (>1). */
    sizes: Record<string, number>;
    maxSize: number;
    /** Took in both DATA and REPLY messages. */
    mixed: number;
    /** Answered inbound DATA with SUCCESS and with another status in the same bundle. */
    partialFailure: number;
  };
  /** Messages taken in from the peer, by type (derived, see file comment). */
  inbound: Record<string, number>;
  /** Messages this ledger queued for the peer, by ClprMessagePayload arm. */
  queued: Record<string, Hits>;
  /** The transaction arm whose execution queued them. */
  queuedBy: Record<string, number>;
  /** Status of every queued REPLY, i.e. the outcome of each inbound DATA message. */
  replyStatuses: Record<string, Hits>;
  channelStatuses: Record<string, number>;
  channelTransitions: Record<string, number>;
  /** Queue entries removed after the peer acknowledged them. */
  acked: number;
  /** A bundle's children: `<arm>` or `<arm>:<selector name>` -> status -> count. */
  dispatch: Record<string, Record<string, number>>;
}

function hex(b: Uint8Array | undefined): string {
  return b ? Buffer.from(b).toString("hex") : "";
}

function stateId(schema: Schema, name: string): number | undefined {
  return schema.enumValues(T.stateIdentifier)[`STATE_ID_${name}`];
}

function dispatchKey(u: TxUnit): string {
  const call = asMessage(u.body?.contractCall);
  const params = asBytes(call?.functionParameters);
  if (!params || params.length < 4) return u.arm;
  const sel = hex(params.subarray(0, 4));
  return `${u.arm}:${CLPR_DISPATCH_SELECTORS[sel] ?? `0x${sel}`}`;
}

/** Undefined when the schema has no CLPR state (not a CLPR-enabled node). */
export function analyzeClpr(
  schema: Schema,
  stream: UnitStream,
  attributor: Attributor,
  opts: DecodeOptions = {},
): ClprCoverage | undefined {
  const channelsId = stateId(schema, "CLPR_CHANNELS");
  const queueId = stateId(schema, "CLPR_MESSAGE_QUEUE");
  const payloadType = schema.root.lookup(`${CLPR_PKG}.ClprMessagePayload`);
  if (channelsId === undefined || queueId === undefined || !(payloadType instanceof protobuf.Type)) return undefined;

  const keyType = schema.type(T.mapChangeKey);
  const valueType = schema.type(T.mapChangeValue);
  const replyStatusNames = schema.enumNames(`${CLPR_PKG}.ClprMessageReplyStatus`);
  const channelStatusNames = schema.enumNames(`${CLPR_PKG}.ClprChannelStatus`);
  const replyName = (v: number) => replyStatusNames[v] ?? `#${v}`;
  const channelName = (v: number) => channelStatusNames[v] ?? `#${v}`;

  const cov: ClprCoverage = {
    surface: {
      payloadArms: payloadType.oneofs?.payload?.fieldsArray.map((f) => f.name) ?? [],
      replyStatuses: Object.values(replyStatusNames),
      channelStatuses: Object.values(channelStatusNames),
    },
    bundles: { total: 0, byStatus: {}, sizes: {}, maxSize: 0, mixed: 0, partialFailure: 0 },
    inbound: {},
    queued: {},
    queuedBy: {},
    replyStatuses: {},
    channelStatuses: {},
    channelTransitions: {},
    acked: 0,
    dispatch: {},
  };
  const bump = (m: Record<string, number>, k: string, by = 1) => (m[k] = (m[k] ?? 0) + by);
  const decodeValue = (raw: unknown, type: protobuf.Type): Decoded | undefined => {
    if (raw instanceof Uint8Array) {
      try {
        return decodeMessage(type, raw, opts);
      } catch {
        return undefined;
      }
    }
    return asMessage(raw as Decoded);
  };

  const channels = new Map<string, { status: number; received: number }>();
  const byTime = indexByTime(stream.units);

  for (const u of stream.units) {
    const { phase, suite } = attributor.attribute(u.time?.ms ?? u.approxMs);
    const top = topLevel(u, byTime);
    let received = 0;
    const replies: string[] = [];

    for (const sc of u.stateChanges) {
      for (const raw of asList(sc.state_changes)) {
        const change = asMessage(raw);
        if (!change) continue;
        const id = asNumber(change.state_id);
        if (id !== channelsId && id !== queueId) continue;
        const update = asMessage(change.map_update);
        if (id === queueId && change.map_delete) {
          cov.acked++;
          continue;
        }
        if (!update) continue;
        const value = decodeValue(update.value, valueType);
        if (id === channelsId) {
          const ch = asMessage(value?.clpr_channel_value);
          if (!ch) continue;
          const key = hex(asBytes(ch.channel_id)) || hex(asBytes(asMessage(decodeValue(update.key, keyType)?.proto_bytes_key)?.value));
          const status = asNumber(ch.status) ?? 0;
          const recv = asNumber(ch.received_message_id) ?? 0;
          const prev = channels.get(key);
          bump(cov.channelStatuses, channelName(status));
          if (!prev) bump(cov.channelTransitions, `(new) → ${channelName(status)}`);
          else if (prev.status !== status) bump(cov.channelTransitions, `${channelName(prev.status)} → ${channelName(status)}`);
          if (prev && recv > prev.received) received += recv - prev.received;
          channels.set(key, { status, received: recv });
        } else {
          const payload = asMessage(asMessage(value?.clpr_message_value)?.payload);
          if (!payload) continue;
          const arm = oneofArm(payloadType, "payload", payload) ?? "(none)";
          addHit((cov.queued[arm] ??= { total: 0 }), phase, suite, undefined);
          bump(cov.queuedBy, top.arm);
          if (arm === "message_reply") {
            const status = replyName(asNumber(asMessage(payload.message_reply)?.status) ?? 0);
            addHit((cov.replyStatuses[status] ??= { total: 0 }), phase, suite, undefined);
            replies.push(status);
          }
        }
      }
    }

    if (u.arm === "clprSubmitBundle" && u.origin !== "child") {
      cov.bundles.total++;
      bump(cov.bundles.byStatus, u.status ?? "(no result)");
      bump(cov.bundles.sizes, received === 0 ? "0" : received === 1 ? "1" : "N");
      cov.bundles.maxSize = Math.max(cov.bundles.maxSize, received);
      const data = replies.length;
      const replyIn = Math.max(0, received - data);
      if (data) bump(cov.inbound, "message", data);
      if (replyIn) bump(cov.inbound, "message_reply", replyIn);
      if (data && replyIn) cov.bundles.mixed++;
      if (replies.includes("SUCCESS") && replies.some((s) => s !== "SUCCESS")) cov.bundles.partialFailure++;
    }

    if (u.origin === "child" && top !== u && top.arm === "clprSubmitBundle") {
      bump((cov.dispatch[dispatchKey(u)] ??= {}), u.status ?? "(no result)");
    }
  }
  return cov;
}
