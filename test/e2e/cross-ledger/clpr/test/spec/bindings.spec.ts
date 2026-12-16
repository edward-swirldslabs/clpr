/**
 * Plan equivalence for the CLPR test files bound with `bindCases`: on the networks of the default
 * presets, each file's area plans every execution the file ran before it was bound, or one equivalent
 * to it (equal signatures, shared/lib/catalog/inventory.ts), and nothing else. A file's migration adds
 * its expectations here.
 */

import { describe, expect, it } from "vitest";
import { bothWays, oneWay, planEquivalence } from "#shared/scenarios/plan-equivalence.js";
import { PROFILES } from "#catalog/profiles.js";
import { readCatalog } from "#shared/catalog/parse.js";
import { CATALOG } from "../../scenarios.js";

const { planned, uncovered } = planEquivalence(CATALOG);

describe("clpr/hiero-compact-proof", () => {
  it("plans the compact bootstrap and verbatim round trips from hiero1 to besu1", () => {
    expect(planned("clpr/hiero-compact-proof", ["clpr-happy-besu-hiero"]))
      .toEqual(oneWay(["HC1", "HC2"], "hiero1", "besu1").sort());
  });
});

describe("clpr/pingpong", () => {
  const PP = ["PP1", "PP2", "PP3"];
  // Before binding: happy-path ran PP1 both ways between besu1 and hiero1, and PP2 and PP3 from besu1;
  // dual-evm-two-relays ran PP1 both ways between besu1 and besu2.
  const before = [
    ...bothWays(["PP1"], "besu1", "hiero1"),
    "PP2 destination=hiero1 source=besu1",
    "PP3 destination=hiero1 source=besu1",
    ...bothWays(["PP1"], "besu1", "besu2"),
  ];

  it("plans PP1, PP2 and PP3 both ways between besu1 and hiero1 in clpr-happy-besu-hiero", () => {
    expect(planned("clpr/pingpong", ["clpr-happy-besu-hiero"])).toEqual(bothWays(PP, "besu1", "hiero1").sort());
  });

  it("plans PP1, PP2 and PP3 once between besu1 and besu2 in clpr-dual-evm-two-relays: its two directions are equivalent", () => {
    expect(planned("clpr/pingpong", ["clpr-dual-evm-two-relays"])).toEqual(oneWay(PP, "besu1", "besu2").sort());
  });

  it("plans every execution the loop-based files ran on the default presets' networks, or one equivalent to it", () => {
    expect(uncovered("clpr/pingpong", before)).toEqual([]);
    expect(planned("clpr/pingpong")).toEqual(
      [
        ...bothWays(PP, "besu1", "hiero1"),
        ...oneWay(PP, "besu1", "besu2"),
      ].sort(),
    );
  });
});

describe("clpr/eth-sync-committee", () => {
  it("plans SC1, SC2 and SC3 from eth1 to hiero1 in clpr-hiero-eth: eth1 is the endpoint with sync committees", () => {
    expect(planned("clpr/eth-sync-committee", ["clpr-hiero-eth"])).toEqual(oneWay(["SC1", "SC2", "SC3"], "eth1", "hiero1").sort());
  });

  it("plans nothing on the default presets, which have no Ethereum endpoint", () => {
    expect(planned("clpr/eth-sync-committee")).toEqual([]);
  });
});

describe("clpr/one-way-messaging", () => {
  // Before binding: happy-path ran OW1 and OW2 both ways between besu1 and hiero1, OW3 from besu1 to
  // hiero1, and OW4 on besu1 as the destination.
  const before = [
    ...bothWays(["OW1", "OW2"], "besu1", "hiero1"),
    ...oneWay(["OW3"], "besu1", "hiero1"),
    "OW4 destination=besu1",
  ];

  it("plans exactly what happy-path ran on the default presets' networks", () => {
    expect(uncovered("clpr/one-way-messaging", before)).toEqual([]);
    expect(planned("clpr/one-way-messaging")).toEqual([...before].sort());
  });
});

describe("clpr/oracle-relay", () => {
  // Before binding: app-oracle-relay ran OR1, OR2 and OR3 from besu1 to hiero1, and OR1 with OR4 from
  // hiero1 to besu1 (one OR1+OR4 test).
  const before = [
    ...oneWay(["OR1", "OR2", "OR3"], "besu1", "hiero1"),
    ...oneWay(["OR1", "OR4"], "hiero1", "besu1"),
  ];

  it("plans exactly what app-oracle-relay ran on the default presets' networks", () => {
    expect(uncovered("clpr/oracle-relay", before)).toEqual([]);
    expect(planned("clpr/oracle-relay")).toEqual([...before].sort());
  });
});

describe("clpr/token-bridges", () => {
  // Before binding: app-token-bridge-lock-and-wrap ran TB1 and TB2 from hiero1 to besu1, and TB3 on
  // besu1; app-token-bridge-lock-and-unlock ran TB4, TB5 and TB6 from hiero1 to besu1, and TB7 on
  // besu1; app-token-bridge-burn-and-mint ran TB8 and TB9 both ways between besu1 and hiero1.
  const before = [
    ...oneWay(["TB1", "TB2", "TB4", "TB5", "TB6"], "hiero1", "besu1"),
    "TB3 destination=besu1",
    "TB7 destination=besu1",
    ...bothWays(["TB8", "TB9"], "besu1", "hiero1"),
  ];

  it("plans exactly what the three token-bridge files ran on the default presets' networks", () => {
    expect(uncovered("clpr/token-bridges", before)).toEqual([]);
    expect(planned("clpr/token-bridges")).toEqual([...before].sort());
  });
});

describe("clpr/nft-bridge", () => {
  // Before binding: app-nft-bridge ran NB1, NB2 and NB3 from hiero1 to besu1.
  const before = oneWay(["NB1", "NB2", "NB3"], "hiero1", "besu1");

  it("plans exactly what app-nft-bridge ran on the default presets' networks", () => {
    expect(uncovered("clpr/nft-bridge", before)).toEqual([]);
    expect(planned("clpr/nft-bridge")).toEqual([...before].sort());
  });
});

describe("clpr/cross-chain-governance", () => {
  // Before binding: app-cross-chain-governance ran GV1 and GV3 from besu1 to hiero1, and GV2 on besu1
  // as the source.
  const before = [...oneWay(["GV1", "GV3"], "besu1", "hiero1"), "GV2 source=besu1"];

  it("plans exactly what app-cross-chain-governance ran on the default presets' networks", () => {
    expect(uncovered("clpr/cross-chain-governance", before)).toEqual([]);
    expect(planned("clpr/cross-chain-governance")).toEqual([...before].sort());
  });
});

describe("clpr/lifecycle", () => {
  // Before binding: connection-lifecycle ran LC1 and LC2 from besu1 to besu2 on the lifecycle channel.
  const before = oneWay(["LC1", "LC2"], "besu1", "besu2");

  it("plans LC1 and LC2 once, from besu1 to besu2, where the lifecycle channel is wired: its two directions are equivalent", () => {
    expect(uncovered("clpr/lifecycle", before)).toEqual([]);
    expect(planned("clpr/lifecycle")).toEqual(before);
  });
});

describe("clpr/parallel", () => {
  // Before binding: parallel-connections ran PC1 both ways between besu1 and besu2, on main and the parallel channel.
  const before = bothWays(["PC1"], "besu1", "besu2");

  it("plans PC1 once, from besu1 to besu2, where the parallel channel is wired: its two directions are equivalent", () => {
    expect(uncovered("clpr/parallel", before)).toEqual([]);
    expect(planned("clpr/parallel")).toEqual(oneWay(["PC1"], "besu1", "besu2"));
  });
});

describe("clpr/endpoint-manifest", () => {
  // Before binding: endpoint-manifest-advance ran EM1 from besu1 to besu2.
  const before = oneWay(["EM1"], "besu1", "besu2");

  it("plans EM1 once, from besu1 to besu2: its two directions are equivalent", () => {
    expect(uncovered("clpr/endpoint-manifest", before)).toEqual([]);
    expect(planned("clpr/endpoint-manifest", ["clpr-dual-evm-two-relays"])).toEqual(before);
  });

  // EM5 is planned too: a proposed case binds like any other, and runs once a test registers it.
  it("plans EM1 from besu1 to hiero1, and EM2 to EM5 from hiero1 to besu1, in clpr-happy-besu-hiero", () => {
    expect(planned("clpr/endpoint-manifest", ["clpr-happy-besu-hiero"])).toEqual(
      [...oneWay(["EM1"], "besu1", "hiero1"), ...oneWay(["EM2", "EM3", "EM4", "EM5"], "hiero1", "besu1")].sort(),
    );
  });
});

describe("clpr/channel-close", () => {
  // Before binding: channel-close ran CC1 closing from hiero1 and CC2 closing from besu1, then CC3 once
  // over both channels, which each closer's CC3 now checks for the channel it closed.
  const before = [
    "CC1 closer=hiero1 peer=besu1",
    "CC2 closer=besu1 peer=hiero1",
    "CC3 closer=besu1 peer=hiero1",
    "CC3 closer=hiero1 peer=besu1",
  ];

  it("plans each close once, and CC3 for each closer, where the close channels are wired", () => {
    expect(uncovered("clpr/channel-close", before)).toEqual([]);
    expect(planned("clpr/channel-close")).toEqual(before);
  });

  it("plans nothing on a preset that doesn't wire the close channels", () => {
    expect(planned("clpr/channel-close", ["clpr-dual-evm-two-relays"])).toEqual([]);
  });
});

describe("clpr/read-apis", () => {
  // Before binding: read-apis ran RA1 on hiero1, RA1+RA2 on besu1, RA3, RA4 and RA8 from besu1 to its
  // channel with hiero1, RA5 and RA6 on besu1's connector and relay on that channel, and RA7 and RA9 on besu1.
  // RA5 and RA6 have no peer role: they read besu1's pair with hiero1 without binding hiero1.
  const before = [
    "RA1 ledger=besu1",
    "RA1 ledger=hiero1",
    "RA2 ledger=besu1",
    ...["RA3", "RA4", "RA8"].map((c) => `${c} ledger=besu1 peer=hiero1`),
    ...["RA5", "RA6", "RA7", "RA9"].map((c) => `${c} ledger=besu1`),
  ];
  // RA10 is new with the relays being admitted into each ledger's manifest. Like RA5, it reads the relay of the pair with Hiero.
  const withRa10 = [...before, "RA10 ledger=besu1"];

  it("plans each case where the loop-based file ran it, with a Hiero peer where it has one, and besu2 as a ledger equivalent to besu1", () => {
    expect(uncovered("clpr/read-apis", before)).toEqual([]);
    expect(planned("clpr/read-apis")).toEqual([...withRa10].sort());
  });
});

describe("clpr/bundle-adversarial", () => {
  const AD = ["AD1", "AD2", "AD3", "AD4", "AD5", "AD6"];
  // Before binding: bundle-adversarial ran every case from besu1 to besu2, on the adversarial-transport channels.
  const before = oneWay(AD, "besu1", "besu2");

  it("plans every case once from besu1 to besu2, where the adversarial channels are wired: its two directions are equivalent", () => {
    expect(uncovered("clpr/bundle-adversarial", before)).toEqual([]);
    expect(planned("clpr/bundle-adversarial")).toEqual(oneWay(AD, "besu1", "besu2").sort());
  });
});

describe("clpr/relay-outage", () => {
  // Before binding: relay-outage ran QR1, QR2 and QR4 from besu1 to besu2, on the adversarial-2 channel. QR3 was
  // skipped unconditionally.
  const before = oneWay(["QR1", "QR2", "QR4"], "besu1", "besu2");

  it("plans every case once from besu1 to besu2, on the adversarial-2 channel", () => {
    expect(uncovered("clpr/relay-outage", before)).toEqual([]);
    // QR3 is ready, not implemented: the plan holds it, and the file registers no test for it.
    expect(planned("clpr/relay-outage")).toEqual(oneWay(["QR1", "QR2", "QR3", "QR4"], "besu1", "besu2").sort());
  });
});

describe("clpr/bundle-prefix-backlog", () => {
  // Before binding: bundle-prefix-backlog ran BP1 from besu1 to besu2, on the backlog channel.
  const before = oneWay(["BP1"], "besu1", "besu2");

  it("plans BP1 once from besu1 to besu2, on the backlog channel", () => {
    expect(uncovered("clpr/bundle-prefix-backlog", before)).toEqual([]);
    expect(planned("clpr/bundle-prefix-backlog")).toEqual(before);
  });
});

describe("clpr/stress", () => {
  const PRESETS = ["clpr-happy-besu-hiero"];
  // Before binding: stress ran ST1, ST2 and ST3 from besu1 to hiero1, in an opt-in preset. The nightly now runs
  // them on its primary's besu1 and hiero1.
  const before = oneWay(["ST1", "ST2", "ST3"], "besu1", "hiero1");

  it("plans ST1, ST2 and ST3 from besu1 to hiero1 on besu1 and hiero1", () => {
    expect(uncovered("clpr/stress", before, PRESETS)).toEqual([]);
    expect(planned("clpr/stress", PRESETS)).toEqual(before);
  });
});

describe("clpr/failure-cases", () => {
  // Before binding: failure-cases ran FC1 from besu1 to hiero1, FC3 from hiero1 to besu1, FC4 on
  // besu1's ClprService and FC5 both ways between besu1 and hiero1. FC5 has no source role: its two
  // directions are FC5 on each ledger as the destination.
  const before = [
    "FC1 destination=hiero1 source=besu1",
    "FC3 destination=besu1 source=hiero1",
    "FC4 ledger=besu1",
    "FC5 destination=besu1",
    "FC5 destination=hiero1",
  ];

  it("plans every execution the loop-based file ran on the default presets' networks, and nothing more", () => {
    expect(uncovered("clpr/failure-cases", before)).toEqual([]);
    expect(planned("clpr/failure-cases")).toEqual([...before].sort());
  });
});

describe("clpr/hiero-failure-paths", () => {
  // HP1 and HP3 are withdrawn: they checked the channel commit-reveal that create-channel replaced.
  // HP7 and HP9 are withdrawn: they checked the connector commit-reveal that create-connector replaced.
  const HIERO = ["HP2", "HP4", "HP5", "HP6", "HP8", "HP10", "HP11", "HP12", "HP13", "HP14", "HP17"];
  // Before binding: hiero-failure-paths ran its transactions on hiero1, and its replies from besu1 to hiero1.
  const before = [...HIERO.map((c) => `${c} hiero=hiero1`), ...oneWay(["HP15", "HP16"], "besu1", "hiero1")];

  it("plans every execution the loop-based file ran on the default presets' networks, and nothing more", () => {
    expect(uncovered("clpr/hiero-failure-paths", before)).toEqual([]);
    expect(planned("clpr/hiero-failure-paths")).toEqual([...before].sort());
  });
});

describe("clpr/service-reverts", () => {
  // SR6 and SR7 are withdrawn: they checked the channel commit-reveal that createChannel replaced.
  // SR10 is withdrawn: it checked the connector commit-reveal that createConnector replaced.
  const withdrawn = ["SR6", "SR7", "SR10"];
  const live = (count: number) => Array.from({ length: count }, (_, i) => `SR${i + 1}`).filter((id) => !withdrawn.includes(id));
  // Before binding: service-reverts called besu2's ClprService, on its main channel with besu1.
  const before = oneWay(live(23), "besu2", "besu1");

  it("plans the cases once between besu1 and besu2, on besu1's ClprService: the two directions are equivalent", () => {
    expect(uncovered("clpr/service-reverts", before)).toEqual([]);
    expect(planned("clpr/service-reverts")).toEqual(oneWay(live(25), "besu1", "besu2").sort());
  });
});

describe("clpr/connector-economics", () => {
  const CE = Array.from({ length: 10 }, (_, i) => `CE${i + 1}`);
  // Before binding: connector-economics sent from besu1 to besu2.
  const before = oneWay(CE, "besu1", "besu2");

  it("plans every execution the loop-based file ran on the default presets' networks, and nothing more", () => {
    expect(uncovered("clpr/connector-economics", before)).toEqual([]);
    expect(planned("clpr/connector-economics")).toEqual([...before].sort());
  });
});

describe("clpr/signer-rotation", () => {
  // New with the four-validator networks: nothing ran before binding.
  // VR6 needs an undone change, which only rotatable/qbft-contract's handle makes.
  it("plans VR1 to VR7 but VR6 once from besu3 to besu1 in clpr-qbft-rotation", () => {
    expect(planned("clpr/signer-rotation", ["clpr-qbft-rotation"])).toEqual(
      oneWay(["VR1", "VR2", "VR3", "VR4", "VR5", "VR7"], "besu3", "besu1").sort(),
    );
  });

  // planned() is the binding plan, before a profile's eligibility: a case a profile excludes by tag still
  // shows there. VR3 and VR7 once carried class:stress, which every profile but the nightly drops,
  // so a dispatch of clpr-qbft-rotation ran only VR1 and VR4 while the test above passed.
  it("leaves VR1 to VR7 but VR6 eligible on every profile a dispatch of clpr-qbft-rotation takes", () => {
    const ids = ["VR1", "VR2", "VR3", "VR4", "VR5", "VR7"];
    const cases = readCatalog().areas.find((a) => a.area === "clpr/signer-rotation")!.cases.filter((c) => ids.includes(c.id));
    expect(cases.map((c) => c.id).sort()).toEqual(ids);
    for (const id of ["pr", "push", "nightly", "manual"] as const) {
      const { excludeTags } = PROFILES[id].eligible;
      expect(cases.filter((c) => c.tags.some((t) => excludeTags.includes(t))).map((c) => c.id), id).toEqual([]);
    }
  });

  // besu4 rotates through its validator contract; besu1 can't rotate, so only besu4 is ever the source.
  it("plans VR1 to VR7 once from besu4 to besu1 in clpr-qbft-contract", () => {
    expect(planned("clpr/signer-rotation", ["clpr-qbft-contract"])).toEqual(
      oneWay(["VR1", "VR2", "VR3", "VR4", "VR5", "VR6", "VR7"], "besu4", "besu1").sort(),
    );
  });

  // VR2, VR3, VR6 and VR7 need a Solidity destination: on Hiero one relay carries both directions, so stopping the
  // relay into it stops the source's too. VR5 resubmits a bundle's submitBundle calldata, which Hiero doesn't show,
  // and VR7's channel is EVM-only.
  it("plans VR1 and VR4 once from besu4 to hiero1 in clpr-qbft-contract-hiero", () => {
    expect(planned("clpr/signer-rotation", ["clpr-qbft-contract-hiero"])).toEqual(oneWay(["VR1", "VR4"], "besu4", "hiero1").sort());
  });

  it("plans nothing on the default presets: no network there can rotate its signers", () => {
    expect(planned("clpr/signer-rotation")).toEqual([]);
  });
});

describe("clpr/qbft-contract-mode", () => {
  // New with besu4: only a validator contract's source binds, and besu1 has none.
  it("plans QC1 to QC3 once from besu4 to besu1 in clpr-qbft-contract", () => {
    expect(planned("clpr/qbft-contract-mode", ["clpr-qbft-contract"])).toEqual(oneWay(["QC1", "QC2", "QC3"], "besu4", "besu1").sort());
  });

  it("plans QC1 to QC3 once from besu4 to hiero1 in clpr-qbft-contract-hiero, against Hiero's native verifier", () => {
    expect(planned("clpr/qbft-contract-mode", ["clpr-qbft-contract-hiero"])).toEqual(oneWay(["QC1", "QC2", "QC3"], "besu4", "hiero1").sort());
  });

  it("plans nothing where no source keeps its set in a validator contract", () => {
    expect(planned("clpr/qbft-contract-mode")).toEqual([]);
    expect(planned("clpr/qbft-contract-mode", ["clpr-qbft-rotation"])).toEqual([]);
  });

  it("leaves QC1 to QC3 eligible on every profile a dispatch of clpr-qbft-contract takes", () => {
    const cases = readCatalog().areas.find((a) => a.area === "clpr/qbft-contract-mode")!.cases;
    expect(cases.map((c) => c.id).sort()).toEqual(["QC1", "QC2", "QC3"]);
    for (const id of ["pr", "push", "nightly", "manual"] as const) {
      const { excludeTags } = PROFILES[id].eligible;
      expect(cases.filter((c) => c.tags.some((t) => excludeTags.includes(t))).map((c) => c.id), id).toEqual([]);
    }
  });
});
