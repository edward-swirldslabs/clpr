# Architecture

EVM notes for this code. The protocol is in [clpr-spec](https://github.com/LFDT-CLPR/clpr-spec).

## Router and logic modules

`ClprService` is the router. It holds all state and the public ABI. Each external function delegates to one of five
logic contracts: `ChannelLogic`, `MessagingLogic`, `BundleLogic`, `ConnectorLogic`, and `AdminLogic`.

- The router and each logic contract inherit `ClprServiceStorage` in the same position. The logic contracts do this
  through `LogicModuleBase`. So all of them use the same slots under DELEGATECALL.
- The logic contracts and `BundleDecodeHelper` are deployed separately and passed to the router constructor
  (`script/deploy/deployCore.ts`). This keeps the router initcode under the EIP-3860 limit.
- `BundleLogic` is separate from `MessagingLogic` to keep both under the EIP-170 runtime limit.
- The system is not upgradeable. The five logic addresses are `immutable`. `_bundleDecodeHelper` is a storage
  variable, written once in the constructor, because module code cannot read the router immutables.
- `LogicModuleBase` has three modifiers: `onlyService`, `whenEnabled`, and `whenInitialized`. A direct call to a
  module address fails `onlyService`.
- Owner checks (`onlyOwner`) are on the router. Logic contracts do not inherit `Ownable`. Module code reads the owner
  with `ClprServiceStorage._getOwner()`.

## Read functions are not `view`

Solidity does not allow `delegatecall` in a `view` function. So the router read functions, for example `getChannel`,
are not `view` in the ABI. Off-chain callers use `eth_call`. `deriveConnectorId` is the exception: `_staticDelegate`
calls it with STATICCALL because it reads no storage.

## Storage

- Add new state only at the end of `ClprServiceStorage`. Do not insert, reorder, or change types. CI fails when the
  layout is different from `storage-layout.json`.
- `ReentrancyGuardTransient` keeps its flag in transient storage, so protocol state starts at slot 0.
- `Ownable._owner` comes after all of `ClprServiceStorage`, at slot 36. `_getOwner()` reads this slot as a literal.
  `ClprStorageLayoutGuardTest` compares `ClprServiceStorageSlots.OWNER` with `storage-layout.json`. If you add
  state, update the literal and `OWNER`.
- Peer EVM verifiers prove slots of this contract: `_channels` at slot 11 and the endpoint manifest commitment at slot
  14. They also prove some `Channel` members (`ClprEvmBundleVerifier`). If one of these slots moves, all deployed peer
  verifiers fail.
- Connector state uses two different keys. The `Connector` record and the in-flight counter use
  `keccak256(channelId ‖ connectorId)`. The queue quota uses the raw `connectorId` inside a mapping by `channelId`.

## Traps

- `ChannelStatusChanged` and `MessageQueued` are file-scope events in `ClprTypes.sol`, so the router and `BundleLib`
  share one selector. Do not move them into a contract.
- The service deletes REPLY and CONTROL messages when the peer acks them. A DATA message stays until its REPLY
  arrives, because REPLY processing reads it.
- `BundleLib.processBundle` changes a memory copy of the `Channel` and writes it back once at the end. Do not write to
  `_channels[id]` in the same call, because the final write replaces it.
- During `onClprMessage` and `onClprResponse`, storage holds the channel state from before the bundle. A read-only
  reentrant call sees this old state.
- A bundle that makes no progress reverts with `NoProgress` (`BundleLib._checkBundleProgress`). A test bundle with no
  messages must make progress in a different way, usually with a new trust anchor. `BundleLib.EmptyBundle` is
  declared, but no code throws it.
- Public keys are 64-byte uncompressed secp256k1 (X‖Y, no `0x04` prefix), because the EVM has no opcode to decompress
  a key. A key of a different length reverts with `ClprInvalidSignature`.
- The connector key signs a hash that includes `block.chainid` and `address(this)`, with the EIP-191 prefix
  (`ConnectorLib.registrationDigest`). Under DELEGATECALL this is the router address, so a signature is valid for one
  deployment only.
- `removeEndpoint` has no in-flight gate. On the EVM, a bundle and its slash are in one transaction, so an endpoint
  cannot leave before it pays.

## Fees and payouts

- `ConnectorLib.charge` calls `payForExecution(amount)`. Then it makes sure that the router balance increased by
  exactly `amount`. If not, the service slashes the connector. Do not replace this with a check of the return value.
- If the fee token pauses transfers or blocks an address, `payForExecution` fails. The service cannot tell this from a
  connector that does not pay, so it slashes the connector. The operator disables the service until the token works
  again (`docs/runbooks/kill-switch.md`).
- For each DATA message, the connector pays the measured gas cost plus `endpointMarginPercent` to the bundle
  submitter. Before the application call, the service limits the gas to what the connector balance can pay
  (`BundleLib._processDataMessageDecoded`). If `tx.gasprice` or `messageExecutionCost` is 0, execution is free.
- Charge and slash proceeds go to the bundle submitter. If that transfer fails, they go to the owner. If that transfer
  also fails, the service credits `_pendingWithdrawals`, and the recipient calls `collectPending`.
- `removeEndpoint` always credits the bond to `_pendingWithdrawals`. `deleteConnector` sends the stake and reverts if
  the transfer fails.
- When `slashCount + 1` reaches `slashBanThreshold`, the connector loses all of its `lockedStake`. Then the service
  deletes the connector entry. It also deletes the entry when a slash leaves no stake (`ConnectorLib.slash`).
