/**
 * The values of a CLPR channel's state machine (ACTIVE -> CLOSING -> DRAINED -> CLOSED) and of a
 * reply's status, as ClprService returns them. They mirror ClprTypes.ConnectionStatus / ReplyStatus in
 * clpr-smart-contracts (src/libraries/ClprTypes.sol), kept in sync by hand.
 */

/** ClprTypes.ConnectionStatus (proto-aligned: PENDING is the proto3 default). */
export const ConnectionStatus = {
  PENDING: 0,
  ACTIVE: 1,
  PAUSED: 2,
  CLOSING: 3,
  DRAINED: 4,
  CLOSED: 5,
} as const;

/** ClprTypes.ReplyStatus. */
export const ReplyStatus = {
  SUCCESS: 0,
  APPLICATION_ERROR: 1,
  CONNECTOR_NOT_FOUND: 2,
  CONNECTOR_UNDERFUNDED: 3,
  REDACTED: 4,
  CONNECTION_CLOSED: 5,
} as const;

const STATUS_NAME: Record<number, string> = Object.fromEntries(
  Object.entries(ConnectionStatus).map(([name, value]) => [value, name]),
);

export function connectionStatusName(status: number | bigint): string {
  return STATUS_NAME[Number(status)] ?? `UNKNOWN(${status})`;
}
