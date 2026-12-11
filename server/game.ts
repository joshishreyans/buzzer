// Game state machine. Transport-agnostic: each player/host is just a `send` function.
import { randomUUID } from "node:crypto";
import { judgeBuzz, rank, settleWindow, type JudgedBuzz } from "./judge.ts";
import { LIMITS } from "./guard.ts";

export type Phase = "locked" | "armed" | "open" | "answering";
export type Mode = "free" | "armed";

export interface Settings {
  points: number;
  wrongPenalty: number;
  falseStartMs: number;
  /** Delay between host pressing Open and buzzers unlocking everywhere (armed mode). */
  openLeadMs: number;
}

type Send = (msg: unknown) => void;

export interface Player {
  id: string;
  token: string;
  /** Network address the player joined from (used to keep kicked devices out). */
  ip: string;
  name: string;
  team: string;
  score: number;
  send: Send | null;
  connected: boolean;
  /** Server-measured RTT (EWMA) and recent samples. */
  rtt: number;
  rttSamples: number[];
  /** Client-reported sync stats. */
  clientStats: { rtt: number | null; jitter: number | null; err: number | null; synced: boolean };
  lockedUntil: number;
}

interface QueueEntry extends JudgedBuzz {
  frozen: boolean;
}

export class Game {
  players = new Map<string, Player>();
  hosts = new Set<Send>();
  phase: Phase = "locked";
  mode: Mode = "free";
  openAt = 0;
  queue: QueueEntry[] = [];
  excluded = new Set<string>();
  settings: Settings = { points: 10, wrongPenalty: 0, falseStartMs: 250, openLeadMs: 150 };
  log: string[] = [];
  /** Increments every new question so clients can tell rounds apart. */
  round = 0;
  private settleTimer: ReturnType<typeof setTimeout> | null = null;
  /** Extra info shown on host screen (LAN URLs, QR). */
  meta: Record<string, unknown> = {};
  /** Kicked devices: address -> time they may rejoin. */
  private bans = new Map<string, number>();

  now: () => number;
  constructor(now: () => number) {
    this.now = now;
  }

  // ---------- connection lifecycle ----------

  /** Join or rejoin. Returns null when the game is full. */
  join(token: string | undefined, name: string, team: string, send: Send, ip = ""): Player | null {
    let p = token ? [...this.players.values()].find((x) => x.token === token) : undefined;
    if (!p && this.players.size >= LIMITS.maxPlayers) return null;
    if (p) {
      p.send = send;
      p.connected = true;
      if (cleanName(name)) p.name = cleanName(name);
      if (typeof team === "string") p.team = cleanName(team);
    } else {
      p = {
        id: randomUUID().slice(0, 8),
        token: randomUUID(),
        ip,
        name: cleanName(name) || `Player ${this.players.size + 1}`,
        team: cleanName(team),
        score: 0,
        send,
        connected: true,
        rtt: 0,
        rttSamples: [],
        clientStats: { rtt: null, jitter: null, err: null, synced: false },
        lockedUntil: 0,
      };
      this.players.set(p.id, p);
      this.addLog(`${p.name} joined`);
    }
    send({ type: "welcome", id: p.id, token: p.token, name: p.name, team: p.team });
    this.broadcast();
    return p;
  }

  /** True while a device kicked by the host is still kept out. */
  isBanned(ip: string): boolean {
    const until = this.bans.get(ip);
    if (until == null) return false;
    if (this.now() < until) return true;
    this.bans.delete(ip);
    return false;
  }

  leave(p: Player) {
    p.connected = false;
    p.send = null;
    this.broadcast();
  }

  addHost(send: Send) {
    this.hosts.add(send);
    this.sendHost(send);
  }

  removeHost(send: Send) {
    this.hosts.delete(send);
  }

  recordRtt(p: Player, rtt: number) {
    if (!(rtt >= 0)) return;
    p.rttSamples.push(rtt);
    if (p.rttSamples.length > 10) p.rttSamples.shift();
    p.rtt = p.rtt ? p.rtt * 0.7 + rtt * 0.3 : rtt;
  }

  /** RTT used for clamping: recent median, robust to one spike. */
  clampRtt(p: Player): number {
    if (!p.rttSamples.length) return 200;
    const s = [...p.rttSamples].sort((a, b) => a - b);
    return s[Math.floor(s.length / 2)];
  }

  // ---------- buzzing ----------

  buzz(p: Player, claimed: number | null, synced: boolean) {
    const arrival = this.now();
    const j = judgeBuzz({ playerId: p.id, claimed, synced, arrival, rtt: this.clampRtt(p) });

    if (this.excluded.has(p.id)) return;
    if (this.queue.some((q) => q.playerId === p.id)) return;
    if (j.t < p.lockedUntil) return;

    const early = this.mode === "armed" && (this.phase === "armed" || (this.phase === "open" && j.t < this.openAt));
    if (early) {
      p.lockedUntil = j.t + this.settings.falseStartMs;
      p.send?.({ type: "falseStart", until: p.lockedUntil });
      this.addLog(`${p.name} false start`);
      this.broadcast();
      return;
    }
    if (this.phase !== "open" && this.phase !== "answering") return;

    const decided = this.queue.some((q) => q.frozen);
    if (decided) {
      // Winner already announced and stays put; everyone behind is still ordered by tap time.
      const [head, ...rest] = this.queue;
      this.queue = [head, ...rank([...rest, { ...j, t: Math.max(j.t, head.t), frozen: true }])];
    } else {
      this.queue = rank([...this.queue, { ...j, frozen: false }]);
      if (!this.settleTimer) {
        const rtts = [...this.players.values()].filter((x) => x.connected).map((x) => this.clampRtt(x));
        this.settleTimer = setTimeout(() => this.settle(), settleWindow(rtts));
      }
    }
    this.broadcast();
  }

  private settle() {
    this.settleTimer = null;
    if (!this.queue.length) return;
    this.queue = rank(this.queue).map((q) => ({ ...q, frozen: true }));
    this.phase = "answering";
    const w = this.players.get(this.queue[0].playerId);
    this.addLog(`${w?.name ?? "?"} buzzed first`);
    this.broadcast();
  }

  // ---------- host actions ----------

  action(op: string, a: Record<string, any> = {}) {
    switch (op) {
      case "reset":
        this.clearRound();
        if (this.mode === "free") {
          this.phase = "open";
          this.openAt = this.now();
        } else {
          this.phase = "armed";
        }
        break;
      case "open":
        if (this.phase === "answering") break;
        this.openAt = this.mode === "armed" ? this.now() + this.settings.openLeadMs : this.now();
        this.phase = "open";
        break;
      case "lock":
        this.clearTimer();
        this.phase = "locked";
        break;
      case "setMode":
        if (a.mode === "free" || a.mode === "armed") this.mode = a.mode;
        this.clearRound();
        this.phase = "locked";
        break;
      case "correct": {
        const p = this.players.get(a.id);
        if (p) {
          p.score += this.settings.points;
          this.addLog(`${p.name} correct (+${this.settings.points})`);
        }
        this.clearTimer();
        this.phase = "locked";
        break;
      }
      case "wrong": {
        const p = this.players.get(a.id);
        if (p) {
          p.score -= this.settings.wrongPenalty;
          this.excluded.add(p.id);
          this.addLog(`${p.name} wrong${this.settings.wrongPenalty ? ` (-${this.settings.wrongPenalty})` : ""}`);
        }
        this.queue = this.queue.filter((q) => q.playerId !== a.id);
        if (!this.queue.length) {
          // Nobody else queued: reopen for everyone still eligible.
          this.phase = "open";
          this.openAt = this.now();
        }
        break;
      }
      case "setScore": {
        const p = this.players.get(a.id);
        if (p && Number.isFinite(+a.score)) p.score = +a.score;
        break;
      }
      case "rename": {
        const p = this.players.get(a.id);
        if (p) {
          if (typeof a.name === "string" && cleanName(a.name)) p.name = cleanName(a.name);
          if (typeof a.team === "string") p.team = cleanName(a.team);
        }
        break;
      }
      case "kick": {
        const p = this.players.get(a.id);
        if (p) {
          p.send?.({ type: "kicked" });
          this.players.delete(p.id);
          if (p.ip) this.bans.set(p.ip, this.now() + LIMITS.kickBanMs);
          this.queue = this.queue.filter((q) => q.playerId !== p.id);
          this.addLog(`${p.name} removed`);
        }
        break;
      }
      case "resetScores":
        for (const p of this.players.values()) p.score = 0;
        break;
      case "settings":
        for (const k of ["points", "wrongPenalty", "falseStartMs", "openLeadMs"] as const) {
          if (Number.isFinite(+a[k]) && +a[k] >= 0) this.settings[k] = Math.min(+a[k], 100000);
        }
        break;
    }
    this.broadcast();
  }

  private clearTimer() {
    if (this.settleTimer) clearTimeout(this.settleTimer);
    this.settleTimer = null;
  }

  private clearRound() {
    this.round++;
    this.clearTimer();
    this.queue = [];
    this.excluded.clear();
    for (const p of this.players.values()) p.lockedUntil = 0;
  }

  // ---------- state out ----------

  private addLog(s: string) {
    this.log.push(s);
    if (this.log.length > 50) this.log.shift();
  }

  hostView() {
    const first = this.queue[0];
    return {
      type: "hostState",
      serverNow: this.now(),
      phase: this.phase,
      mode: this.mode,
      openAt: this.openAt,
      settings: this.settings,
      decided: this.queue.some((q) => q.frozen),
      /** How long after the buzzers opened the winner tapped (ms). */
      reactionMs: first && this.openAt ? Math.max(0, first.t - this.openAt) : null,
      queue: this.queue.map((q) => ({
        id: q.playerId,
        name: this.players.get(q.playerId)?.name ?? "?",
        team: this.players.get(q.playerId)?.team ?? "",
        gapMs: first ? q.t - first.t : 0,
        source: q.source,
      })),
      excluded: [...this.excluded],
      players: [...this.players.values()].map((p) => ({
        id: p.id,
        name: p.name,
        team: p.team,
        score: p.score,
        connected: p.connected,
        rtt: Math.round(p.rtt * 10) / 10,
        jitter: p.clientStats.jitter,
        err: p.clientStats.err,
        synced: p.clientStats.synced,
      })),
      log: this.log.slice(-12),
      ...this.meta,
    };
  }

  private sendHost(send: Send) {
    send(this.hostView());
  }

  broadcast() {
    const hv = this.hostView();
    for (const h of this.hosts) h(hv);
    const winnerId = this.phase === "answering" ? this.queue[0]?.playerId : undefined;
    const winner = winnerId ? this.players.get(winnerId) : undefined;
    for (const p of this.players.values()) {
      if (!p.send) continue;
      const idx = this.queue.findIndex((q) => q.playerId === p.id);
      p.send({
        type: "state",
        phase: this.phase,
        round: this.round,
        mode: this.mode,
        openAt: this.openAt,
        rank: idx >= 0 ? idx + 1 : null,
        decided: this.queue.some((q) => q.frozen),
        excluded: this.excluded.has(p.id),
        lockedUntil: p.lockedUntil,
        score: p.score,
        name: p.name,
        team: p.team,
        winner: winner ? winner.name : null,
      });
    }
  }
}

function cleanName(s: unknown): string {
  return typeof s === "string" ? s.replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069<>]/g, "").trim().slice(0, 24) : "";
}
