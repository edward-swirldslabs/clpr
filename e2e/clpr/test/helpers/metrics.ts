export interface LatencyResult {
  sendTimestampMs: number;
  responseTimestampMs: number;
  latencyMs: number;
}

export interface ThroughputResult {
  totalMessages: number;
  totalTimeMs: number;
  messagesPerSecond: number;
  allCompleted: boolean;
}

export interface Stats {
  min: number;
  max: number;
  mean: number;
  median: number;
  p95: number;
  p99: number;
  samples: number;
}

/**
 * Measures the round-trip latency for a single message.
 *
 * @param sendFn - Async function that sends the message; resolves when the send
 *                 is submitted (not confirmed).
 * @param waitFn - Async function that resolves when the response is received.
 * @returns Timestamps and computed latency in milliseconds.
 */
export async function measureLatency(
  sendFn: () => Promise<void>,
  waitFn: () => Promise<void>,
): Promise<LatencyResult> {
  const sendTimestampMs = Date.now();
  await sendFn();
  await waitFn();
  const responseTimestampMs = Date.now();
  return {
    sendTimestampMs,
    responseTimestampMs,
    latencyMs: responseTimestampMs - sendTimestampMs,
  };
}

/**
 * Measures throughput by sending `count` messages concurrently and waiting for
 * all of them to be acknowledged.
 *
 * @param count      - Number of messages to send.
 * @param sendFn     - Async factory that sends the i-th message (0-indexed).
 * @param waitAllFn  - Async function that resolves when all messages are done.
 * @returns Aggregate throughput metrics.
 */
export async function measureThroughput(
  count: number,
  sendFn: (index: number) => Promise<void>,
  waitAllFn: () => Promise<void>,
): Promise<ThroughputResult> {
  const start = Date.now();

  // Fire all sends concurrently, collect any errors
  const sendResults = await Promise.allSettled(
    Array.from({ length: count }, (_, i) => sendFn(i)),
  );

  const allSent = sendResults.every((r) => r.status === "fulfilled");

  let allCompleted = false;
  try {
    await waitAllFn();
    allCompleted = allSent; // only true if every send also succeeded
  } catch {
    allCompleted = false;
  }

  const totalTimeMs = Date.now() - start;
  const messagesPerSecond = totalTimeMs > 0 ? (count / totalTimeMs) * 1_000 : 0;

  return { totalMessages: count, totalTimeMs, messagesPerSecond, allCompleted };
}

/**
 * Computes descriptive statistics over an array of latency samples (in ms).
 *
 * @param latencies - Array of latency values in milliseconds.
 * @returns Statistical summary.
 */
export function computeStats(latencies: number[]): Stats {
  if (latencies.length === 0) {
    throw new Error("Cannot compute stats on an empty array");
  }

  const sorted = [...latencies].sort((a, b) => a - b);
  const samples = sorted.length;

  const min = sorted[0];
  const max = sorted[samples - 1];
  const mean = sorted.reduce((acc, v) => acc + v, 0) / samples;

  const percentile = (p: number): number => {
    const idx = Math.ceil((p / 100) * samples) - 1;
    return sorted[Math.max(0, Math.min(idx, samples - 1))];
  };

  return {
    min,
    max,
    mean,
    median: percentile(50),
    p95: percentile(95),
    p99: percentile(99),
    samples,
  };
}
