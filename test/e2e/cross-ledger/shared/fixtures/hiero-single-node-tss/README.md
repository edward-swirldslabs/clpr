# Pre-built single-node TSS genesis

`genesis-network.json.gz` is a pre-built TSS network description for the local single
consensus node, generated with hiero-consensus-node's TSS library (3.23.0: a 64-byte ledger id and
an 11,368-byte WRAPS proof). It already contains the TSS material (hinTS/history + the WRAPS proof),
so the node does **not** build the WRAPS proof at genesis — it loads this file and starts
TSS-complete.

It uses the gossip keypair in `keys/` and the node admin key, and describes node 0.0.3 on shard 0,
realm 0. `shared/lib/genesis-tss-bootstrap.spec.ts` checks this.

## How `create-network-hiero-single-node.sh` uses it

- It stages the fixture into the node at `data/genesis-tss/` (via Solo's `--local-build-path`).
- The node loads it at startup because `solo-application.properties` sets
  `networkAdmin.upgradeSysFilesLoc=/opt/hgcapp/services-hedera/HapiApp2.0/data/genesis-tss`.
- A dedicated dir (not `data/config`) is used so Solo's own generated
  `genesis-network.json` doesn't overwrite it.
- It replaces `node.serviceEndpoint` with an address both relays in the cluster and the host reach (the Docker bridge gateway on Linux, the ClusterIP of `haproxy-node1-svc` elsewhere) and port 50211; the node advertises its HAPI TLS port 50212 on the same address, which a second forward serves. The roster entry is left as is.

## Block Node and Mirror Node bootstrap

The genesis TSS state is injected into the node, so block 0 carries no `LedgerIdPublication`
transaction, which is where the Block Node and the Mirror Node importer normally learn the ledger id
to verify TSS block proofs. Without it the Block Node rejects every block
(`MISSING_VERIFICATION_DATA`), the consensus node back-pressures and stops handling transactions.
`shared/lib/genesis-tss-bootstrap.ts` derives both from the fixture:

- the Block Node's `tss-bootstrap-roster.json`, copied into its pod by `create-network-hiero-single-node.sh`;
- the serialized `LedgerIdPublicationTransactionBody` mounted into the importer through the
  `ledger-id-publication` ConfigMap (`solo-mirror-values.yaml`, created by `install_mirror_node`).

From TSS 3.23.0 the library embeds the WRAPS verification parameters. So the fixture has no
`historyProofVerificationKey`, and the bootstrap leaves out what used to carry it:
`LedgerIdPublication` field 2, now `reserved`, and the Block Node's `wrapsVerificationKey`, which
v0.45 ignores.

The Mirror Node and Block Node releases must run a TSS library that verifies the node's proofs, so
their defaults are pinned with it (`e2e_hiero_component_tag` in `helpers.sh`).

## Required matching keys

Two keys must correspond to the genesis, or the node won't start:

1. **Gossip signing keypair** — `keys/s-private-node1.pem` and `keys/s-public-node1.pem`.
   Its self-signed certificate (`CN=s-node1`) must equal the `gossipCaCertificate` in the
   genesis, or the platform aborts with *"The signing certificate does not
   match the signing private key"*. `create-network-hiero-single-node.sh` pins these into Solo's key cache after
   keygen so `consensus network deploy` installs them as the node's signing key.
2. **Node admin key** — taken from `hiero-consensus-node/hedera-node/configuration/dev/node-admin-keys.json`
   and copied into the local build's `data/config/node-admin-keys.json` (uploaded via
   `--local-build-path`); must match the genesis's `adminKey`.

These are the keys of node1 in hiero-consensus-node's own subprocess test networks, which is why its
fixture generator produces a matching genesis without extra key setup.

Place the gossip keypair under `keys/` here (gitignored-sized but committed intentionally for
local/e2e use). Overrides: `HIERO_GENESIS_TSS_FILE`, `HIERO_NODE_GOSSIP_KEYS_DIR`,
`HIERO_NODE_ADMIN_KEYS_SRC`.

## Regenerating the fixture

Regenerate it whenever HCN changes the TSS proof format or the genesis file layout (a TSS library
upgrade that HCN's own `tss-startup-assets` fixtures were regenerated for is the usual sign). It
needs only a JDK, no cluster; on a laptop the build and the cold TSS bootstrap take about 4 minutes.

The current fixture was generated from HCN `main` at `f3151247974c59a8d0a19f294fcb5c430db421af`
(2026-10-26, TSS 3.23.0).

HCN's `ClprFixtureGeneratorSuite` (`hedera-node/test-clients`, see `tss-startup-assets/README.md`
there) generates its own fixtures by bringing a subprocess network up cold, waiting for WRAPS, and
exporting the merged `genesis-network.json` at a freeze. Its networks run on shard 11, realm 12,
so add a network for ours on shard 0, realm 0:

1. In a scratch HCN checkout at the commit you want, add this test to
   `hedera-node/test-clients/src/main/java/com/hedera/services/bdd/suites/clpr/ClprFixtureGeneratorSuite.java`,
   and remove the class's `@Disabled("Fixture generator")`:

   ```java
   @MultiNetworkHapiTest({@Network(name = "clprE2e", shard = 0, realm = 0)})
   @DisplayName("Generate the clpr-e2e single-node fixture")
   Stream<DynamicTest> generateClprE2eFixture(final SubProcessNetwork clprE2e) {
       return multiNetworkHapiTest("generateClprE2eFixture", Stream.of(liveness("clprE2e liveness", clprE2e)));
   }
   ```

2. Run it from the HCN checkout root:

   ```bash
   ./gradlew :test-clients:testSubprocess --tests "*ClprFixtureGeneratorSuite.generateClprE2eFixture" \
     "-PsysProp.hapi.spec.test.overrides=tss.forceMockSignatures=false,clpr.enabled=true,hedera.transaction.maxBytes=16384"
   ```

3. Copy the result over the committed fixture:

   ```bash
   cp hedera-node/test-clients/tss-startup-assets/clprE2e-genesis-network.json.gz \
     <clpr-e2e>/shared/fixtures/hiero-single-node-tss/genesis-network.json.gz
   ```

4. Update the commit above, and run `npm run test:unit -- shared/lib/genesis-tss-bootstrap.spec.ts`.
   It fails if the new fixture doesn't match `keys/`, isn't a shard 0 / realm 0 single node, or has
   another ledger id length; update the length there, and at the top of this file, if that change
   is expected.

The ledger id changes with every regeneration. Nothing in this repo pins it: both bootstraps read it
from the fixture, and an EVM peer's HieroVerifier takes it from hiero1's config proof.
