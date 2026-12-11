// Small defensive helpers: who may connect, how fast, and what reaches the console.
import { isIP } from "node:net";
import type { IncomingMessage } from "node:http";

/** Limits. Generous for a real quiz, tight enough that one device can't swamp it. */
export const LIMITS = {
  maxPlayers: 40,
  /** Open live connections per device (loopback exempt). Covers reconnect overlap. */
  connectionsPerIp: 6,
  /** Messages per connection: bucket size and refill per second. A phone sends ~6/s. */
  msgBurst: 60,
  msgPerSec: 30,
  /** Close a connection that keeps hammering after this many dropped messages. */
  maxDropped: 300,
  /** Renames per connection: each one is broadcast to everybody. */
  renameBurst: 3,
  renamePerSec: 1,
  /** Phone error reports per device. */
  diagBurst: 5,
  diagPerSec: 0.2,
  /** How long a kicked device stays out. */
  kickBanMs: 2 * 60_000,
};

/**
 * The Host header must be "localhost" or a bare IP address. A domain name means the
 * request came through a DNS-rebinding trick (a website pointing its name at this laptop).
 */
export function isSafeHost(host: string | undefined): boolean {
  if (!host) return false;
  let name: string;
  try {
    name = new URL(`http://${host}`).hostname;
  } catch {
    return false;
  }
  if (name.startsWith("[") && name.endsWith("]")) name = name.slice(1, -1);
  return name === "localhost" || isIP(name) !== 0;
}

/**
 * Browsers always send Origin on WebSocket upgrades. Only our own pages may connect, so a
 * website open in another tab on the laptop can't take over the host controls.
 * No Origin means a non-browser client (tests, tools), which no website can drive.
 */
export function isAllowedOrigin(req: IncomingMessage): boolean {
  const origin = req.headers.origin;
  if (origin === undefined) return true;
  try {
    const u = new URL(origin);
    return u.protocol === "http:" && u.host === req.headers.host;
  } catch {
    return false;
  }
}

/** Security headers for every page and file. */
export function securityHeaders(host: string): Record<string, string> {
  return {
    "content-security-policy": [
      "default-src 'none'",
      "script-src 'self'",
      "style-src 'self' 'unsafe-inline'",
      "img-src 'self' data:",
      `connect-src 'self' ws://${host}`,
      "manifest-src 'self'",
      "base-uri 'none'",
      "form-action 'none'",
      "frame-ancestors 'none'",
    ].join("; "),
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
    "referrer-policy": "no-referrer",
    "cross-origin-resource-policy": "same-origin",
  };
}

/** Classic token bucket. `take()` returns false when the caller is over the limit. */
export class Bucket {
  private tokens: number;
  private last: number;
  private burst: number;
  private perSec: number;
  private now: () => number;
  constructor(burst: number, perSec: number, now: () => number) {
    this.burst = burst;
    this.perSec = perSec;
    this.now = now;
    this.tokens = burst;
    this.last = now();
  }
  take(): boolean {
    const t = this.now();
    this.tokens = Math.min(this.burst, this.tokens + ((t - this.last) / 1000) * this.perSec);
    this.last = t;
    if (this.tokens < 1) return false;
    this.tokens -= 1;
    return true;
  }
}

/** One printable line: no terminal escape codes, line breaks or bidi tricks. */
export function cleanLog(s: string, max = 300): string {
  return s.replace(/[\u0000-\u001f\u007f-\u009f‎‏‪-‮⁦-⁩]/g, " ").slice(0, max);
}
