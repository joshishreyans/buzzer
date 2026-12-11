// Game state machine. Transport-agnostic: each player/host is just a `send` function.
import { randomUUID } from "node:crypto";
import { judgeBuzz, rank, settleWindow, type JudgedBuzz } from "./judge.ts";
import { LIMITS } from "./guard.ts";
import { SOUNDS } from "../client/sounds.js";

export type Phase = "locked" | "armed" | "open" | "answering";
export type Mode = "free" | "armed";

export interface Settings {
  points: number;
  wrongPenalty: number;
  falseStartMs: number;
  /** Delay between host pressing Open and buzzers unlocking everywhere (armed mode). */
  openLeadMs: number;
  /** Seconds the first buzzer gets to answer; 0 = no timer. */
  answerSec: number;
  /** When the answer timer runs out, mark the answer wrong automatically. */
  autoWrong: boolean;
  /** One buzz per team: the first teammate to tap answers for the team. */
  teamBuzz: boolean;
}

export interface Wifi {
  ssid: string;
  password: string;
  security: "WPA" | "nopass";
}

/** Number of buzz sounds the host screen can play (length of SOUNDS in client/sounds.js). */
export const SOUND_COUNT = SOUNDS.length;
const UNDO_DEPTH = 30;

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

/** The part of a player that is saved to disk and kept for undo. */
export interface SavedPlayer {
  id: string;
  token: string;
  ip: string;
  name: string;
  team: string;
  score: number;
}

export interface SaveData {
  version: 1;
  players: SavedPlayer[];
  settings: Settings;
  mode: Mode;
  round: number;
  log: string[];
  sounds: Record<string, number>;
  wifi: Wifi | null;
}

interface QueueEntry extends JudgedBuzz {
  frozen: boolean;
}

interface Snapshot {
  label: string;
  round: number;
  players: SavedPlayer[];
  queue: QueueEntry[];
  excluded: string[];
  phase: Phase;
  openAt: number;
  bans: [string, number][];
}

const UNDOABLE = new Set(["correct", "wrong", "kick", "setScore", "resetScores"]);

export class Game {
  players = new Map<string, Player>();
  hosts = new Set<Send>();
  phase: Phase = "locked";
  mode: Mode = "free";
  openAt = 0;
  queue: QueueEntry[] = [];
  excluded = new Set<string>();
  settings: Settings = {
    points: 10, wrongPenalty: 0, falseStartMs: 250, openLeadMs: 150,
    answerSec: 0, autoWrong: false, teamBuzz: false,
  };
  log: string[] = [];
  /** Increments every new question so clients can tell rounds apart. */
  round = 0;
  /** Server time the current answer timer ends (0 = no timer running). */
  answerEndsAt = 0;
  timeUp = false;
  /** Buzz sound per team ("t:<team>") or teamless player ("p:<id>"). */
  sounds: Record<string, number> = {};
  wifi: Wifi | null = null;
  wifiQrSvg: string | null = null;
  /** Extra info shown on host screen (LAN URLs, QR). */
  meta: Record<string, unknown> = {};
  /** Makes a QR code SVG (injected so the game stays free of I/O). */
  qr: ((text: string) => Promise<string>) | null = null;
  /** Called after every state change (used to save the game). */
  onChange: (() => void) | null = null;

  private settleTimer: ReturnType<typeof setTimeout> | null = null;
  private answerTimer: ReturnType<typeof setTimeout> | null = null;
  private undoStack: Snapshot[] = [];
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
      p = makePlayer({
        id: randomUUID().slice(0, 8),
        token: randomUUID(),
        ip,
        name: cleanName(name) || `Player ${this.players.size + 1}`,
        team: cleanName(team),
        score: 0,
      });
      p.send = send;
      p.connected = true;
      this.players.set(p.id, p);
      this.addLog(`${p.name} joined`);
    }
    this.assignSound(p);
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

  // ---------- teams ----------

  private teamKey(p: Player): string | null {
    return this.settings.teamBuzz && p.team ? p.team.toLowerCase() : null;
  }

  /** Out for this question: answered wrong, or (team rule) a teammate did. */
  private isOut(p: Player): boolean {
    if (this.excluded.has(p.id)) return true;
    const key = this.teamKey(p);
    if (!key) return false;
    for (const id of this.excluded) {
      const q = this.players.get(id);
      if (q && this.teamKey(q) === key) return true;
    }
    return false;
  }

  /** Team rule: the teammate already in the queue, if any. */
  private teammateInQueue(p: Player): Player | null {
    const key = this.teamKey(p);
    if (!key) return null;
    for (const q of this.queue) {
      const t = this.players.get(q.playerId);
      if (t && t.id !== p.id && this.teamKey(t) === key) return t;
    }
    return null;
  }

  /** Team rule: keep only each team's earliest tap. */
  private onePerTeam(queue: QueueEntry[]): QueueEntry[] {
    const seen = new Set<string>();
    return queue.filter((q) => {
      const p = this.players.get(q.playerId);
      const key = p ? this.teamKey(p) : null;
      if (!key) return true;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }

  // ---------- sounds ----------

  soundKey(p: Player): string {
    return p.team ? "t:" + p.team.toLowerCase() : "p:" + p.id;
  }

  /** Give a new team/player the first sound nobody else is using. */
  private assignSound(p: Player) {
    const live = new Set([...this.players.values()].map((x) => this.soundKey(x)));
    for (const k of Object.keys(this.sounds)) if (!live.has(k)) delete this.sounds[k];
    const key = this.soundKey(p);
    if (this.sounds[key] != null) return;
    const used = new Set(Object.values(this.sounds));
    let pick = 0;
    while (used.has(pick) && pick < SOUND_COUNT) pick++;
    this.sounds[key] = pick < SOUND_COUNT ? pick : Object.keys(this.sounds).length % SOUND_COUNT;
  }

  // ---------- buzzing ----------

  buzz(p: Player, claimed: number | null, synced: boolean) {
    const arrival = this.now();
    const j = judgeBuzz({ playerId: p.id, claimed, synced, arrival, rtt: this.clampRtt(p) });

    if (this.isOut(p)) return;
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
      if (this.teammateInQueue(p)) return;
      // Winner already announced and stays put; everyone behind is still ordered by tap time.
      const [head, ...rest] = this.queue;
      this.queue = [head, ...rank([...rest, { ...j, t: Math.max(j.t, head.t), frozen: true }])];
    } else {
      // Teammates may both land inside the settle window; the earlier tap wins at settle time.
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
    this.queue = this.onePerTeam(rank(this.queue)).map((q) => ({ ...q, frozen: true }));
    this.phase = "answering";
    const w = this.players.get(this.queue[0].playerId);
    this.addLog(`${w?.name ?? "?"} buzzed first`);
    this.startAnswerTimer();
    this.broadcast();
  }

  // ---------- answer timer ----------

  private startAnswerTimer() {
    this.clearAnswerTimer();
    const sec = this.settings.answerSec;
    if (!(sec > 0) || !this.queue.length) return;
    this.answerEndsAt = this.now() + sec * 1000;
    this.answerTimer = setTimeout(() => this.onTimeUp(), sec * 1000);
  }

  private clearAnswerTimer() {
    if (this.answerTimer) clearTimeout(this.answerTimer);
    this.answerTimer = null;
    this.answerEndsAt = 0;
    this.timeUp = false;
  }

  private onTimeUp() {
    this.answerTimer = null;
    if (this.phase !== "answering" || !this.queue.length) return;
    const head = this.players.get(this.queue[0].playerId);
    this.addLog(`${head?.name ?? "?"} ran out of time`);
    if (this.settings.autoWrong && head) {
      this.action("wrong", { id: head.id });
    } else {
      this.timeUp = true;
      this.broadcast();
    }
  }

  // ---------- host actions ----------

  action(op: string, a: Record<string, any> = {}) {
    if (op === "undo") return this.undo();
    if (UNDOABLE.has(op)) {
      const label = this.undoLabel(op, a);
      if (!label) return;
      this.pushUndo(label);
    }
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
        this.clearAnswerTimer();
        this.phase = "locked";
        break;
      case "setMode":
        if (a.mode === "free" || a.mode === "armed") this.mode = a.mode;
        this.clearRound();
        this.phase = "locked";
        break;
      case "correct": {
        const p = this.players.get(a.id)!;
        p.score += this.settings.points;
        this.addLog(`${p.name} correct (+${this.settings.points})`);
        this.clearTimer();
        this.clearAnswerTimer();
        this.phase = "locked";
        break;
      }
      case "wrong": {
        const p = this.players.get(a.id)!;
        p.score -= this.settings.wrongPenalty;
        this.excluded.add(p.id);
        this.addLog(`${p.name} wrong${this.settings.wrongPenalty ? ` (-${this.settings.wrongPenalty})` : ""}`);
        this.queue = this.queue.filter((q) => {
          const t = this.players.get(q.playerId);
          return q.playerId !== p.id && !(t && this.isOut(t));
        });
        if (this.queue.length) {
          this.startAnswerTimer(); // next in line gets a fresh clock
        } else {
          // Nobody else queued: reopen for everyone still eligible.
          this.clearAnswerTimer();
          this.phase = "open";
          this.openAt = this.now();
        }
        break;
      }
      case "setScore": {
        const p = this.players.get(a.id)!;
        p.score = +a.score;
        break;
      }
      case "rename": {
        const p = this.players.get(a.id);
        if (p) {
          if (typeof a.name === "string" && cleanName(a.name)) p.name = cleanName(a.name);
          if (typeof a.team === "string") p.team = cleanName(a.team);
          this.assignSound(p);
        }
        break;
      }
      case "kick": {
        const p = this.players.get(a.id)!;
        const wasHead = this.queue[0]?.playerId === p.id;
        p.send?.({ type: "kicked" });
        this.players.delete(p.id);
        this.queue = this.queue.filter((q) => q.playerId !== p.id);
        if (p.ip) this.bans.set(p.ip, this.now() + LIMITS.kickBanMs);
        this.addLog(`${p.name} removed`);
        if (wasHead && this.phase === "answering") {
          if (this.queue.length) this.startAnswerTimer();
          else {
            this.clearAnswerTimer();
            this.phase = "locked";
          }
        }
        break;
      }
      case "resetScores":
        for (const p of this.players.values()) p.score = 0;
        this.addLog("Scores reset");
        break;
      case "settings":
        for (const k of ["points", "wrongPenalty", "falseStartMs", "openLeadMs", "answerSec"] as const) {
          if (a[k] !== "" && a[k] != null && Number.isFinite(+a[k]) && +a[k] >= 0) {
            this.settings[k] = Math.min(+a[k], k === "answerSec" ? 600 : 100000);
          }
        }
        for (const k of ["autoWrong", "teamBuzz"] as const) {
          if (typeof a[k] === "boolean") this.settings[k] = a[k];
        }
        break;
      case "cycleSound":
        if (typeof a.key === "string" && this.sounds[a.key] != null) {
          this.sounds[a.key] = (this.sounds[a.key] + 1) % SOUND_COUNT;
        }
        break;
      case "setSound":
        if (typeof a.key === "string" && this.sounds[a.key] != null && Number.isInteger(a.sound) && a.sound >= 0 && a.sound < SOUND_COUNT) {
          this.sounds[a.key] = a.sound;
        }
        break;
      case "setWifi":
        this.setWifi(a);
        break;
      case "newGame":
        for (const p of this.players.values()) p.send?.({ type: "newGame" });
        this.players.clear();
        this.clearRound();
        this.round = 0;
        this.phase = "locked";
        this.log = [];
        this.sounds = {};
        this.undoStack = [];
        this.bans.clear();
        this.addLog("New game started");
        break;
    }
    this.broadcast();
  }

  // ---------- undo ----------

  /** What an undoable action will be called, or null if it would do nothing. */
  private undoLabel(op: string, a: Record<string, any>): string | null {
    if (op === "resetScores") return "reset scores";
    const p = this.players.get(a.id);
    if (!p) return null;
    if (op === "correct") return `${p.name} correct`;
    if (op === "wrong") return `${p.name} wrong`;
    if (op === "kick") return `remove ${p.name}`;
    if (op === "setScore") return a.score !== "" && Number.isFinite(+a.score) ? `${p.name}'s score` : null;
    return null;
  }

  private pushUndo(label: string) {
    this.undoStack.push({
      label,
      round: this.round,
      players: [...this.players.values()].map(savePlayer),
      queue: this.queue.map((q) => ({ ...q })),
      excluded: [...this.excluded],
      phase: this.phase,
      openAt: this.openAt,
      bans: [...this.bans],
    });
    if (this.undoStack.length > UNDO_DEPTH) this.undoStack.shift();
  }

  private undo() {
    const s = this.undoStack.pop();
    if (!s) return;
    for (const sp of s.players) {
      const p = this.players.get(sp.id);
      if (p) {
        p.score = sp.score;
        p.name = sp.name;
        p.team = sp.team;
      } else {
        this.players.set(sp.id, makePlayer(sp)); // a removed player comes back, offline until they reload
      }
    }
    this.bans = new Map(s.bans);
    // Only rewind the question itself if we are still on it.
    if (s.round === this.round) {
      this.clearTimer();
      this.queue = s.queue;
      this.excluded = new Set(s.excluded);
      this.phase = s.phase;
      this.openAt = s.openAt;
      if (this.phase === "answering" && this.queue.length) this.startAnswerTimer();
      else this.clearAnswerTimer();
    }
    this.addLog(`Undid ${s.label}`);
    this.broadcast();
  }

  // ---------- Wi-Fi ----------

  private setWifi(a: Record<string, any>) {
    const ssid = typeof a.ssid === "string" ? a.ssid.replace(/[\u0000-\u001f]/g, "").slice(0, 32) : "";
    const password = typeof a.password === "string" ? a.password.replace(/[\u0000-\u001f]/g, "").slice(0, 63) : "";
    if (!ssid.trim()) {
      this.wifi = null;
    } else {
      this.wifi = { ssid, password, security: a.security === "nopass" || !password ? "nopass" : "WPA" };
    }
    this.refreshWifiQr();
  }

  /** Re-make the "join this Wi-Fi" QR code after the network details change. */
  refreshWifiQr() {
    const wifi = this.wifi;
    this.wifiQrSvg = null;
    if (!wifi || !this.qr) return;
    this.qr(wifiQrText(wifi)).then((svg) => {
      if (this.wifi !== wifi) return;
      this.wifiQrSvg = svg;
      this.broadcast();
    }, () => {});
  }

  // ---------- saving ----------

  toJSON(): SaveData {
    return {
      version: 1,
      players: [...this.players.values()].map(savePlayer),
      settings: { ...this.settings },
      mode: this.mode,
      round: this.round,
      log: this.log,
      sounds: this.sounds,
      wifi: this.wifi,
    };
  }

  /** Load a saved game. Players come back offline and rejoin with their saved token. */
  restore(d: any) {
    if (!d || d.version !== 1) return;
    const str = (x: unknown, max: number) => (typeof x === "string" ? x.slice(0, max) : "");
    for (const sp of Array.isArray(d.players) ? d.players.slice(0, LIMITS.maxPlayers) : []) {
      if (!sp || typeof sp.id !== "string" || typeof sp.token !== "string") continue;
      const p = makePlayer({
        id: str(sp.id, 40), token: str(sp.token, 80), ip: str(sp.ip, 64),
        name: cleanName(sp.name) || "Player", team: cleanName(sp.team),
        score: Number.isFinite(sp.score) ? sp.score : 0,
      });
      this.players.set(p.id, p);
    }
    if (d.settings && typeof d.settings === "object") this.action("settings", d.settings);
    if (d.mode === "free" || d.mode === "armed") this.mode = d.mode;
    if (Number.isInteger(d.round) && d.round >= 0) this.round = d.round;
    if (Array.isArray(d.log)) this.log = d.log.filter((x: unknown) => typeof x === "string").slice(-50);
    if (d.sounds && typeof d.sounds === "object") {
      for (const [k, v] of Object.entries(d.sounds)) {
        if (Number.isInteger(v) && (v as number) >= 0 && (v as number) < SOUND_COUNT) this.sounds[k] = v as number;
      }
    }
    if (d.wifi && typeof d.wifi === "object") this.setWifi(d.wifi);
    for (const p of this.players.values()) this.assignSound(p);
  }

  /** Stop timers (server shutdown). */
  dispose() {
    this.clearTimer();
    this.clearAnswerTimer();
  }

  // ---------- round helpers ----------

  private clearTimer() {
    if (this.settleTimer) clearTimeout(this.settleTimer);
    this.settleTimer = null;
  }

  private clearRound() {
    this.round++;
    this.clearTimer();
    this.clearAnswerTimer();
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
    const soundOf = (id: string) => {
      const p = this.players.get(id);
      return p ? this.sounds[this.soundKey(p)] ?? 0 : 0;
    };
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
      answerEndsAt: this.answerEndsAt,
      timeUp: this.timeUp,
      undo: this.undoStack.at(-1)?.label ?? null,
      queue: this.queue.map((q) => ({
        id: q.playerId,
        name: this.players.get(q.playerId)?.name ?? "?",
        team: this.players.get(q.playerId)?.team ?? "",
        gapMs: first ? q.t - first.t : 0,
        source: q.source,
        sound: soundOf(q.playerId),
      })),
      excluded: [...this.players.values()].filter((p) => this.isOut(p)).map((p) => p.id),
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
        soundKey: this.soundKey(p),
        sound: this.sounds[this.soundKey(p)] ?? 0,
      })),
      log: this.log.slice(-12),
      wifi: this.wifi,
      wifiQrSvg: this.wifiQrSvg,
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
        excluded: this.isOut(p),
        teammate: this.teammateInQueue(p)?.name ?? null,
        lockedUntil: p.lockedUntil,
        answerEndsAt: this.answerEndsAt,
        timeUp: this.timeUp,
        score: p.score,
        name: p.name,
        team: p.team,
        winner: winner ? winner.name : null,
      });
    }
    this.onChange?.();
  }
}

function makePlayer(s: SavedPlayer): Player {
  return {
    ...s,
    send: null,
    connected: false,
    rtt: 0,
    rttSamples: [],
    clientStats: { rtt: null, jitter: null, err: null, synced: false },
    lockedUntil: 0,
  };
}

function savePlayer(p: Player): SavedPlayer {
  return { id: p.id, token: p.token, ip: p.ip, name: p.name, team: p.team, score: p.score };
}

/** Text of a "join this Wi-Fi" QR code (the format phone cameras understand). */
export function wifiQrText(w: Wifi): string {
  const e = (s: string) => s.replace(/([\\;,:"])/g, "\\$1");
  return w.security === "nopass"
    ? `WIFI:T:nopass;S:${e(w.ssid)};;`
    : `WIFI:T:WPA;S:${e(w.ssid)};P:${e(w.password)};;`;
}

function cleanName(s: unknown): string {
  return typeof s === "string" ? s.replace(/[\u0000-\u001f\u007f-\u009f‎‏‪-‮⁦-⁩<>]/g, "").trim().slice(0, 24) : "";
}
