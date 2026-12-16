// Build an encrypted PKCS#8 PEM for an Ed25519 private key in the exact format
// yahcli's ConfigManager.unlocks() expects. Used to materialize the genesis
// treasury (0.0.2) payer key, since Solo provisions 0.0.2 with Ed25519
// and CLPR setup-connections.ts pays as the treasury (-p 2). Mirrors the
// existing secp256k1 helper (GenYahcliPem) for the deployer account.
//
// Args:
//   args[0] = 32-byte Ed25519 private key as hex (no 0x prefix)
//   args[1] = output PEM path
//   args[2] = passphrase

import com.hedera.node.app.hapi.utils.keys.Ed25519Utils;

public class GenYahcliPemEd25519 {
    public static void main(String[] args) throws Exception {
        if (args.length != 3) {
            System.err.println("usage: GenYahcliPemEd25519 <hexKey> <outPath> <passphrase>");
            System.exit(2);
        }
        byte[] keyBytes = new byte[32];
        for (int i = 0; i < 32; i++) {
            keyBytes[i] = (byte) Integer.parseInt(args[0].substring(2 * i, 2 * i + 2), 16);
        }
        Ed25519Utils.writeKeyTo(keyBytes, args[1], args[2]);
        System.out.println(args[1]);
    }
}
