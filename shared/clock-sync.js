// Clock sync shared by the browser (player page) and Node (tests).
// NTP / Cristian style: client sends t0, server replies ts, client receives at t1.
//   rtt    = t1 - t0
//   offset = ts - (t0 + t1) / 2      (server time = local time + offset)
// Samples with the smallest RTT have the least room for asymmetric delay, so
// we estimate the offset from the best few of the recent samples.

const MAX_SAMPLES = 24;
const BEST_N = 5;

export class ClockSync {
  constructor() {
    /** @type {{rtt:number, offset:number}[]} */
    this.samples = [];
  }

  /** Record one ping/pong round trip (all values in ms). */
  addSample(t0, ts, t1) {
    const rtt = t1 - t0;
    if (!(rtt >= 0) || !Number.isFinite(ts)) return;
    this.samples.push({ rtt, offset: ts - (t0 + t1) / 2 });
    if (this.samples.length > MAX_SAMPLES) this.samples.shift();
  }

  best() {
    return [...this.samples].sort((a, b) => a.rtt - b.rtt).slice(0, BEST_N);
  }

  /** Estimated server-minus-local offset in ms, or null until we have data. */
  get offset() {
    const best = this.best();
    if (best.length === 0) return null;
    const offs = best.map((s) => s.offset).sort((a, b) => a - b);
    return offs[Math.floor(offs.length / 2)];
  }

  /** Lowest recent RTT (ms). */
  get minRtt() {
    const best = this.best();
    return best.length ? best[0].rtt : null;
  }

  /** Average RTT over all recent samples (ms). */
  get avgRtt() {
    if (!this.samples.length) return null;
    return this.samples.reduce((s, x) => s + x.rtt, 0) / this.samples.length;
  }

  /** Jitter = spread of recent RTTs (ms). */
  get jitter() {
    if (this.samples.length < 2) return null;
    const r = this.samples.map((s) => s.rtt);
    return Math.max(...r) - Math.min(...r);
  }

  /**
   * Worst-case error bound of the offset estimate (ms): half the best RTT
   * (unknown asymmetry) plus disagreement between the best samples.
   */
  get errorBound() {
    const best = this.best();
    if (best.length < 3) return Infinity;
    const offs = best.map((s) => s.offset);
    return best[0].rtt / 2 + (Math.max(...offs) - Math.min(...offs)) / 2;
  }

  /**
   * Practical precision (ms): how much the best samples disagree. Assumes the
   * network is roughly symmetric (true on a LAN), so high ping alone doesn't hurt.
   */
  get precision() {
    const best = this.best();
    if (best.length < 3) return Infinity;
    const offs = best.map((s) => s.offset);
    return (Math.max(...offs) - Math.min(...offs)) / 2;
  }

  get synced() {
    return this.precision <= 10;
  }

  /** Convert a local performance.now()-style time to server time. */
  toServer(localMs) {
    const o = this.offset;
    return o == null ? null : localMs + o;
  }

  toLocal(serverMs) {
    const o = this.offset;
    return o == null ? null : serverMs - o;
  }
}
