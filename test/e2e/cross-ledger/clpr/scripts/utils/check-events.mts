import { ethers } from "ethers";
import "#shared/load-env.js";
import { getBesuSigner, requireEnv } from "#shared/chains.js";
import { getPingPong } from "../../test/helpers/contracts.ts";

const besuSigner = getBesuSigner();
const provider = besuSigner.provider!;
const pingPongBesuAddr = requireEnv("PING_PONG_BESU_ADDRESS");
const pp = getPingPong(pingPongBesuAddr, besuSigner);

const latest = await provider.getBlockNumber();
console.log("latest block:", latest);
console.log("PingPong Besu:", pingPongBesuAddr);
console.log("CONNECTION_ID:", requireEnv("CONNECTION_ID"));

const logs = await pp.queryFilter(pp.filters.MessageReceived(), 0, latest);
console.log("\nMessageReceived events:", logs.length);
for (const log of logs) {
  const [cid, sender, data] = (log as ethers.EventLog).args as any;
  console.log("  - connectionId:", cid, "sender:", sender, "dataHex:", data);
}

const respLogs = await pp.queryFilter(pp.filters.ResponseReceived(), 0, latest);
console.log("\nResponseReceived events:", respLogs.length);
for (const log of respLogs) {
  const [cid, mid, status, data] = (log as ethers.EventLog).args as any;
  console.log("  - connectionId:", cid, "messageId:", mid?.toString(), "status:", status?.toString(), "dataHex:", data);
}
