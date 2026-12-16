// SPDX-License-Identifier: Apache-2.0
import com.hedera.cryptography.hints.HintsLibraryBridge;
import java.io.PrintWriter;
import java.nio.file.*;
import java.util.*;

/** Emits bounded deterministic test vectors and verdicts from the released JNI implementation. */
public class Differential {
    static final HintsLibraryBridge LIB = HintsLibraryBridge.getInstance();
    static final HexFormat HEX = HexFormat.of();
    static int vectors, accepted;

    static byte[] read(Path fixtures, String name) throws Exception {
        return Files.readAllBytes(fixtures.resolve(name + ".bin"));
    }

    static void emit(PrintWriter out, byte[] key, byte[] signature, byte[] message) {
        boolean valid;
        try {
            valid = LIB.verifyAggregate(signature, message, key, 1, 3);
        } catch (RuntimeException invalidInput) {
            valid = false;
        }
        out.printf("%s|%s|%s|%s%n", valid ? "1" : "0", HEX.formatHex(key),
            HEX.formatHex(signature), HEX.formatHex(message));
        vectors++;
        if (valid) accepted++;
    }

    static void mutate(PrintWriter out, byte[] key, byte[] signature, byte[] message) {
        // Coordinate ends, infinity/encoding flags, VK domain/weight, and signature scalar boundaries.
        int[] keyOffsets = {0,1,7,8,39,40,87,88,135,136,183,184,231,232,279,280,327,
            328,375,376,423,424,471,472,519,520,567,568,615,616,663,664,711,
            712,759,760,807,808,855,856,903,904,951,952,999,1000,1047,1048,1095};
        int[] sigOffsets = {0,47,48,95,96,127,128,175,176,223,224,271,272,319,320,
            367,368,415,416,463,464,511,512,559,560,607,608,655,656,703,704,
            751,752,799,800,847,848,895,896,943,944,991,992,1039,1040,1087,
            1088,1119,1120,1151,1152,1183,1184,1215,1216,1247};
        for (int offset : keyOffsets) {
            for (int mask : new int[]{1,32,64,128}) {
                byte[] altered = key.clone(); altered[offset] ^= (byte)mask;
                emit(out, altered, signature, message);
            }
        }
        for (int offset : sigOffsets) {
            byte[] altered = signature.clone(); altered[offset] ^= 1;
            emit(out, key, altered, message);
        }
        Random random = new Random(0x48494e54534cL);
        for (int i=0; i<96; i++) {
            byte[] altered = signature.clone(); altered[random.nextInt(altered.length)] ^= (byte)(1 << random.nextInt(8));
            emit(out, key, altered, message);
        }
        for (int delta : new int[]{-1,1}) {
            emit(out, Arrays.copyOf(key,key.length+delta), signature, message);
            emit(out, key, Arrays.copyOf(signature,signature.length+delta), message);
        }
        byte[] wrongMessage = message.clone(); wrongMessage[0] ^= 1;
        emit(out,key,signature,wrongMessage);
    }

    public static void main(String[] args) throws Exception {
        Path fixtures = Path.of(args[0]);
        try (var out = new PrintWriter(Files.newBufferedWriter(Path.of(args[1])))) {
            for (int i=0; i<8; i++) {
                emit(out,read(fixtures,"key"+i),read(fixtures,"link"+i),read(fixtures,"key"+(i+1)));
            }
            byte[] message = read(fixtures,"block-root");
            emit(out,read(fixtures,"key5"),read(fixtures,"block-signature"),message);
            emit(out,read(fixtures,"key-wide"),read(fixtures,"wide-signature"),message);
            emit(out,read(fixtures,"key0"),read(fixtures,"threshold-equal"),read(fixtures,"key1"));
            for (int n : new int[]{16,64}) {
                for (String weight : new String[]{"below","equal","above"}) {
                    emit(out,read(fixtures,"key-weighted"+n),read(fixtures,"weighted"+n+"-"+weight),message);
                }
            }
            mutate(out,read(fixtures,"key0"),read(fixtures,"link0"),read(fixtures,"key1"));
            if(out.checkError()) throw new IllegalStateException("Could not write corpus");
        }
        System.out.printf("Native verdicts: %d vectors, %d accepted, %d rejected.%n",vectors,accepted,vectors-accepted);
    }
}
