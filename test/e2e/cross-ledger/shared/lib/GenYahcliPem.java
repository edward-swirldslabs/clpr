// Build an encrypted PKCS#8 PEM for a secp256k1 private key in the exact format
// yahcli's ConfigManager.unlocks() expects (ENCRYPTED PRIVATE KEY, PBES2 with
// AES-256-CBC + HMAC-SHA384, 10 000 iterations). Runs against yahcli.jar's
// classpath to reuse the canonical writer in com.hedera.node.app.hapi.utils.keys.
//
// Args:
//   args[0] = 32-byte secp256k1 private key as hex (no 0x prefix)
//   args[1] = output PEM path
//   args[2] = passphrase

import com.hedera.node.app.hapi.utils.keys.KeyUtils;
import com.hedera.node.app.hapi.utils.keys.Secp256k1Utils;

public class GenYahcliPem {
    public static void main(String[] args) throws Exception {
        if (args.length != 3) {
            System.err.println("usage: GenYahcliPem <hexKey> <outPath> <passphrase>");
            System.exit(2);
        }
        byte[] keyBytes = new byte[32];
        for (int i = 0; i < 32; i++) {
            keyBytes[i] = (byte) Integer.parseInt(args[0].substring(2 * i, 2 * i + 2), 16);
        }
        var pk = Secp256k1Utils.readECKeyFrom(keyBytes);
        KeyUtils.writeKeyTo(pk, args[1], args[2]);
        System.out.println(args[1]);
    }
}
