import { ethers } from "ethers";

/**
 * Test processes that run concurrently must not send from one key: each keeps its own nonce view,
 * so two of them pick the same nonce and one tx silently replaces the other. Setting
 * E2E_TX_SENDER_ID gives a process its own sender, derived from the base (deployer) key and funded
 * by the test runner before the process starts.
 */
export const TX_SENDER_ID_ENV = "E2E_TX_SENDER_ID";

export function deriveTxSenderKey(baseKey: string, senderId: string): string {
  if (!senderId) throw new Error("senderId must be a non-empty string");
  const normalizedBaseKey = baseKey.startsWith("0x") ? baseKey : `0x${baseKey}`;
  return ethers.keccak256(ethers.concat([ethers.getBytes(normalizedBaseKey), ethers.toUtf8Bytes(senderId)]));
}

/** The key this process sends ordinary transactions from: derived when E2E_TX_SENDER_ID is set. */
export function resolveTxSenderKey(baseKey: string): string {
  const senderId = process.env[TX_SENDER_ID_ENV];
  return senderId ? deriveTxSenderKey(baseKey, senderId) : baseKey;
}
