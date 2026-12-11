// Pure fairness logic: turn raw buzz reports into a trusted ranking.
// No I/O here so it can be unit-tested and simulated.

export interface RawBuzz {
  playerId: string;
  /** Tap time as claimed by the client, already converted to server clock (ms). null if client had no sync. */
  claimed: number | null;
  /** Whether the client says its clock sync is good. */
  synced: boolean;
  /** Server receive time (ms, server clock). */
  arrival: number;
  /** Server-measured round-trip time to this client (ms). */
  rtt: number;
}

export interface JudgedBuzz {
  playerId: string;
  /** Time used for ranking (server clock, ms). */
  t: number;
  arrival: number;
  /** How the time was derived. */
  source: "synced" | "clamped" | "estimated";
}

/** Slack allowed beyond the measured RTT before we distrust a claimed timestamp. */
export const CLAMP_TOLERANCE_MS = 40;

/**
 * Decide the time to rank a buzz by.
 * - Trust the client's synced tap time, but only inside what the network can explain:
 *   it cannot be after arrival, nor earlier than arrival - (rtt + tolerance).
 * - Without good sync, estimate tap = arrival - rtt/2.
 */
export function judgeBuzz(b: RawBuzz): JudgedBuzz {
  const rtt = Math.max(0, b.rtt || 0);
  if (b.claimed == null || !b.synced || !Number.isFinite(b.claimed)) {
    return { playerId: b.playerId, t: b.arrival - rtt / 2, arrival: b.arrival, source: "estimated" };
  }
  const lower = b.arrival - (rtt + CLAMP_TOLERANCE_MS);
  const upper = b.arrival;
  if (b.claimed < lower) return { playerId: b.playerId, t: lower, arrival: b.arrival, source: "clamped" };
  if (b.claimed > upper) return { playerId: b.playerId, t: upper, arrival: b.arrival, source: "clamped" };
  return { playerId: b.playerId, t: b.claimed, arrival: b.arrival, source: "synced" };
}

/**
 * How long to wait after the first buzz arrives before declaring a winner,
 * so a slower-network player who tapped earlier can still win.
 */
export function settleWindow(rtts: number[]): number {
  const maxRtt = rtts.length ? Math.max(...rtts) : 0;
  return Math.min(150, Math.max(30, maxRtt / 2 + 20));
}

/** Sort by ranking time; ties broken by arrival. */
export function rank<T extends { t: number; arrival: number }>(buzzes: T[]): T[] {
  return [...buzzes].sort((a, b) => a.t - b.t || a.arrival - b.arrival);
}
