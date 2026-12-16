import { ethers } from "ethers";
import { describe, expect, it, vi } from "vitest";

import { NonceSafeWallet } from "./nonce-safe-wallet.js";

const KEY = `0x${"42".repeat(32)}`;

describe("NonceSafeWallet", () => {
  it("retries a send the node refused as nonce too low, and returns the retried send", async () => {
    const wallet = new NonceSafeWallet(KEY);
    const send = vi.spyOn(ethers.Wallet.prototype, "sendTransaction");
    const refused = Object.assign(new Error("nonce too low"), { code: "NONCE_EXPIRED" });
    send.mockRejectedValueOnce(refused).mockResolvedValueOnce({ hash: "0xok" } as ethers.TransactionResponse);

    const sent = await wallet.sendTransaction({ to: wallet.address });

    expect(sent.hash).toBe("0xok");
    expect(send).toHaveBeenCalledTimes(2);
    send.mockRestore();
  });

  it("does not retry other errors", async () => {
    const wallet = new NonceSafeWallet(KEY);
    const send = vi.spyOn(ethers.Wallet.prototype, "sendTransaction").mockRejectedValue(new Error("execution reverted"));

    await expect(wallet.sendTransaction({ to: wallet.address })).rejects.toThrow("execution reverted");
    expect(send).toHaveBeenCalledTimes(1);
    send.mockRestore();
  });

  it("stays a NonceSafeWallet when connected to a provider", () => {
    expect(new NonceSafeWallet(KEY).connect(null)).toBeInstanceOf(NonceSafeWallet);
  });
});
