/**
 * The ping-pong applications a CLPR endpoint hosts for the round trips of clpr/pingpong. Each kind of
 * endpoint hosts its own kind:
 *   - with the Solidity ClprService, an E2EApplication (clpr-smart-contracts), armed with its reply
 *     before a message arrives, which records every onClprMessage and onClprResponse call;
 *   - on Hiero, the PingPong fixture (clpr/test/fixtures/contracts), which echoes the payload it
 *     receives as its reply, sends through Hiero's CLPR system contract, and emits an event per call.
 *
 * An application is deployed once per run for each channel and network, so the bindings of a pair
 * share that pair's two applications, and no other suite sends to them or from them: the first call an
 * application records after a send is the one that send caused. Payloads are UTF-8 strings.
 */

import { ethers } from "ethers";
import { requireEnv } from "#shared/chains.js";
import { siblingDir } from "#shared/paths.js";
import { loadArtifact } from "#shared/artifacts.js";
import { waitForDeploymentWithTimeout } from "#shared/evm-signer.js";
import type { EvmClient } from "#shared/chains/evm.js";
import { waitForCount, waitForMessageReceived, waitForResponse } from "#shared/wait-for-response.js";
import { coreKeys } from "#clpr/wiring/networks.js";
import { deliveryWaitMs, loadFixtureArtifact, ReplyStatus } from "./app-harness.js";
import type { Channel } from "./channels.js";
import { clprServiceMergedAbi } from "./contracts.js";

/** Hiero's CLPR system contract, which an application on Hiero is constructed with. */
const HIERO_CLPR_PRECOMPILE = "0x000000000000000000000000000000000000016e";

/** A message as the target application recorded it. */
export interface Delivery {
  channelId: string;
  payload: string;
}

/** A reply as the sending application recorded it. Its status is a ReplyStatus name. */
export interface Reply {
  channelId: string;
  status: string;
  payload: string;
}

export interface SentMessage {
  /** Whether the send's receipt holds the source service's MessageQueued; undefined where that service emits no EVM event. */
  readonly queued?: boolean;
  /** Wait until the target application has recorded the message. */
  delivered(): Promise<Delivery>;
  /** Wait until the sending application has recorded the reply. */
  reply(): Promise<Reply>;
}

/** One endpoint's ping-pong application on one channel. */
export interface PingPongApp {
  readonly network: string;
  readonly address: string;
  /** Prepare the reply this application gives the next message it receives: the payload that reply carries. */
  replyTo(message: string): Promise<string>;
  /** Send `message` to `target` over the channel. */
  send(target: PingPongApp, message: string): Promise<SentMessage>;
}

const encode = (text: string) => ethers.hexlify(ethers.toUtf8Bytes(text));

function decode(data: string): string {
  try {
    return ethers.toUtf8String(data);
  } catch {
    return data;
  }
}

function statusName(status: bigint | number): string {
  const found = Object.entries(ReplyStatus).find(([, value]) => value === BigInt(status));
  return found ? found[0] : `status ${status}`;
}

/** Where an application starts looking for what arrives after a send. */
type Mark = { block: number } | { messages: bigint; responses: bigint } | { seen: ReadonlySet<string> };

/** What every kind of application shares: a send is marked on both ends, submitted, then awaited on both. */
abstract class PingPongBase<Receipt> implements PingPongApp {
  abstract readonly network: string;
  abstract readonly address: string;
  abstract replyTo(message: string): Promise<string>;
  protected abstract mark(): Promise<Mark>;
  protected abstract submit(target: PingPongBase<unknown>, data: string): Promise<Receipt>;
  protected abstract queued(receipt: Receipt): boolean | undefined;
  /** Wait up to `timeoutMs` for the message the mark precedes. */
  protected abstract received(mark: Mark, timeoutMs: number): Promise<Delivery>;
  /** Wait up to `timeoutMs` for the reply the mark precedes. */
  protected abstract replied(mark: Mark, timeoutMs: number): Promise<Reply>;

  async send(target: PingPongApp, message: string): Promise<SentMessage> {
    if (!(target instanceof PingPongBase)) throw new Error("[pingpong] the target must be an application pingpong-apps.ts deployed");
    const [targetMark, ownMark] = await Promise.all([target.mark(), this.mark()]);
    console.log(`[pingpong] ${this.network} -> ${target.network}: sending "${message}"`);
    const receipt = await this.submit(target, encode(message));
    return {
      queued: this.queued(receipt),
      // The message leaves from here; its reply's round trip leaves from both ends.
      delivered: () => target.received(targetMark, deliveryWaitMs(this.network)),
      reply: () => this.replied(ownMark, deliveryWaitMs(this.network, target.network)),
    };
  }
}

/** An application on an EVM: a contract, sent from through the track's signer. */
abstract class App extends PingPongBase<ethers.TransactionReceipt> {
  constructor(
    protected readonly client: EvmClient,
    protected readonly channel: Channel,
    protected readonly contract: ethers.Contract,
    readonly address: string,
  ) {
    super();
  }

  get network(): string {
    return this.client.network;
  }

  protected async confirm(tx: ethers.TransactionResponse, what: string): Promise<ethers.TransactionReceipt> {
    const receipt = await this.client.waitFinal(tx);
    if (!receipt.ok) throw new Error(`[pingpong] ${what} on ${this.network} failed with status ${receipt.status} (tx ${tx.hash})`);
    return receipt.raw;
  }
}

/** An E2EApplication: armed with its reply, and read through the calls it records. */
class ArmedApp extends App {
  constructor(client: EvmClient, channel: Channel, contract: ethers.Contract, address: string, private readonly service: string) {
    super(client, channel, contract, address);
  }

  async replyTo(message: string): Promise<string> {
    const reply = `PONG:${message}`;
    await this.confirm(await this.client.write(this.contract.setResponse, [encode(reply)], { gas: "appCall" }), "setResponse");
    return reply;
  }

  protected async mark(): Promise<Mark> {
    const [messages, responses] = await Promise.all([this.count("getMessageCallCount"), this.count("getResponseCallCount")]);
    return { messages, responses };
  }

  protected async submit(target: PingPongBase<unknown>, data: string): Promise<ethers.TransactionReceipt> {
    const args = [this.service, this.channel.id, this.channel.connectorId, target.address, data];
    return this.confirm(await this.client.write(this.contract.send, args, { gas: "appCall", headroom: true }), "send");
  }

  protected queued(receipt: ethers.TransactionReceipt): boolean {
    const service = new ethers.Interface(clprServiceMergedAbi());
    return receipt.logs.some((log) => {
      try {
        return service.parseLog({ topics: [...log.topics], data: log.data })?.name === "MessageQueued";
      } catch {
        return false;
      }
    });
  }

  protected async received(mark: Mark, timeoutMs: number): Promise<Delivery> {
    const { messages } = mark as { messages: bigint };
    await waitForCount(() => this.count("getMessageCallCount"), messages + 1n, timeoutMs, `${this.network} onClprMessage`);
    const call = await this.contract.messageCalls(messages);
    return { channelId: call.channelId, payload: decode(call.messageData) };
  }

  protected async replied(mark: Mark, timeoutMs: number): Promise<Reply> {
    const { responses } = mark as { responses: bigint };
    await waitForCount(() => this.count("getResponseCallCount"), responses + 1n, timeoutMs, `${this.network} onClprResponse`);
    const call = await this.contract.responseCalls(responses);
    return { channelId: call.channelId, status: statusName(call.status), payload: decode(call.responseData) };
  }

  private async count(method: "getMessageCallCount" | "getResponseCallCount"): Promise<bigint> {
    return (await this.contract[method]()) as bigint;
  }
}

/** The PingPong fixture: it echoes what it receives, and is read through its events. */
class EchoApp extends App {
  async replyTo(message: string): Promise<string> {
    return message;
  }

  protected async mark(): Promise<Mark> {
    return { block: (await this.client.provider.getBlockNumber()) + 1 };
  }

  protected async submit(target: PingPongBase<unknown>, data: string): Promise<ethers.TransactionReceipt> {
    const args = [this.channel.id, this.channel.connectorId, target.address, data];
    return this.confirm(await this.client.write(this.contract.serve, args, { gas: "appCall", headroom: true }), "serve");
  }

  protected queued(): undefined {
    return undefined;
  }

  protected async received(mark: Mark, timeoutMs: number): Promise<Delivery> {
    const { block } = mark as { block: number };
    const log = await waitForMessageReceived(this.contract, this.channel.id, { timeoutMs, fromBlock: block });
    const [channelId, , messageData] = log.args as unknown as [string, string, string];
    return { channelId, payload: decode(messageData) };
  }

  protected async replied(mark: Mark, timeoutMs: number): Promise<Reply> {
    const { block } = mark as { block: number };
    const log = await waitForResponse(this.contract, this.channel.id, undefined, { timeoutMs, fromBlock: block });
    const [channelId, , status, responseData] = log.args as unknown as [string, bigint, bigint, string];
    return { channelId, status: statusName(status), payload: decode(responseData) };
  }
}

/** Deployed addresses, by channel and network: one application each per run. */
const deployed = new Map<string, Promise<string>>();

async function deployOnce(
  client: EvmClient,
  channel: Channel,
  name: string,
  artifact: { abi: ethers.InterfaceAbi; bytecode: string },
  args: unknown[],
): Promise<string> {
  const key = `${channel.id}@${client.network}`;
  let address = deployed.get(key);
  if (!address) {
    address = (async () => {
      const factory = new ethers.ContractFactory(artifact.abi, artifact.bytecode, client.trackSigner());
      const contract = await waitForDeploymentWithTimeout(await factory.deploy(...args, client.gasOverrides("appDeploy")));
      const at = await contract.getAddress();
      console.log(`[pingpong] deployed ${name} on ${client.network} for channel ${channel.id}: ${at}`);
      return at;
    })();
    deployed.set(key, address);
    address.catch(() => deployed.delete(key));
  }
  return address;
}

/** An E2EApplication on `client`'s network, whose ClprService is recorded under its core keys. */
export async function armedApp(client: EvmClient, channel: Channel): Promise<PingPongApp> {
  const service = requireEnv(coreKeys(client.network).clprService);
  const artifact = loadArtifact(siblingDir("clpr-smart-contracts", "CLPR_SMART_CONTRACTS_DIR"), "E2EApplication.sol", "E2EApplication");
  const address = await deployOnce(client, channel, "E2EApplication", artifact, []);
  return new ArmedApp(client, channel, new ethers.Contract(address, artifact.abi, client.trackSigner()), address, service);
}

/** The PingPong fixture on Hiero's EVM, sending through Hiero's CLPR system contract. */
export async function echoApp(client: EvmClient, channel: Channel): Promise<PingPongApp> {
  const artifact = loadFixtureArtifact("PingPong");
  const address = await deployOnce(client, channel, "PingPong", artifact, [HIERO_CLPR_PRECOMPILE]);
  return new EchoApp(client, channel, new ethers.Contract(address, artifact.abi, client.trackSigner()), address);
}
