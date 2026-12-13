// Game state machine. Transport-agnostic: each player/host is just a `send` function.
import { randomUUID } from "node:crypto";
import { judgeBuzz, rank, settleWindow, type JudgedBuzz } from "./judge.ts";
import { LIMITS } from "./guard.ts";
import { SOUNDS } from "../client/sounds.js";
import { COLORS, EMOJIS } from "../client/looks.js";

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

/** A team's (or teamless player's) colour and emoji: positions in COLORS and EMOJIS. */
export interface Look {
  color: number;
  emoji: number;
}

export interface Question {
  q: string;
  a: string;
}
export const MAX_QUESTIONS = 500;

/** Per-player numbers for the end-of-game awards. */
export interface Stats {
  buzzes: number;
  /** Times this player buzzed first. */
  wins: number;
  correct: number;
  wrong: number;
  /** Sum and count of reaction times (tap time minus buzzers opening), ms. */
  reactSum: number;
  reactN: number;
  fastest: number | null;
}
const newStats = (): Stats => ({ buzzes: 0, wins: 0, correct: 0, wrong: 0, reactSum: 0, reactN: 0, fastest: null });

/** Number of buzz sounds the host screen can play (length of SOUNDS in client/sounds.js). */
export const SOUND_COUNT = SOUNDS.length;
const UNDO_DEPTH = 30;

type Send = (msg: unknown) => void;

export interface Player {
  id: string;
  token: string;
  /** Network address the player joined from (used to keep blocked devices out). */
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
  stats: Stats;
  /** When this player joined their current team (lower = earlier); decides the captain. */
  teamSince: number;
}

/** The part of a player that is saved to disk and kept for undo. */
export interface SavedPlayer {
  id: string;
  token: string;
  ip: string;
  name: string;
  team: string;
  score: number;
  stats?: Stats;
  teamSince?: number;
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
  looks?: Record<string, Look>;
  questions?: Question[];
  qIndex?: number;
  revealed?: boolean;
  blocked?: { ip: string; name: string }[];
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
  bans: [string, Blocked][];
}

/** A device the host blocked: kept out until the host unblocks it. */
export interface Blocked {
  name: string;
  at: number;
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
  /** Sound indexes in the order new teams get them: clips that are present first. */
  soundOrder: number[] = SOUNDS.map((_, i) => i);
  /** Sounds whose clip file is missing (they play as a beep). */
  missingSounds: number[] = [];
  wifi: Wifi | null = null;
  wifiQrSvg: string | null = null;
  /** Colour and emoji per team ("t:<team>") or teamless player ("p:<id>"), like sounds. */
  looks: Record<string, Look> = {};
  /** The host's question list, and where we are in it (-1 = not started; length = finished). */
  questions: Question[] = [];
  qIndex = -1;
  revealed = false;
  /** Showing the final podium and awards. */
  podium = false;
  /** Extra info shown on host screen (LAN URLs, QR). */
  meta: Record<string, unknown> = {};
  /** Makes a QR code SVG (injected so the game stays free of I/O). */
  qr: ((text: string) => Promise<string>) | null = null;
  /** Called after every state change (used to save the game). */
  onChange: (() => void) | null = null;

  private settleTimer: ReturnType<typeof setTimeout> | null = null;
  private answerTimer: ReturnType<typeof setTimeout> | null = null;
  private undoStack: Snapshot[] = [];
  /** Blocked devices, by network address. Removed (not blocked) players may simply rejoin. */
  private bans = new Map<string, Blocked>();

  now: () => number;
  constructor(now: () => number) {
    this.now = now;
  }

  // ---------- connection lifecycle ----------

  /** Join or rejoin. Returns null when the game is full. */
  join(token: string | undefined, name: string, team: string, send: Send, ip = "", look?: { color?: unknown; emoji?: unknown }): Player | null {
    let p = token ? [...this.players.values()].find((x) => x.token === token) : undefined;
    if (!p && this.players.size >= LIMITS.maxPlayers) return null;
    if (p) {
      p.send = send;
      p.connected = true;
      if (cleanName(name)) p.name = cleanName(name);
      if (typeof team === "string") this.setTeam(p, cleanName(team));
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
    this.assignLook(p, look);
    send({ type: "welcome", id: p.id, token: p.token, name: p.name, team: p.team });
    this.broadcast();
    return p;
  }

  /** True if the host blocked this device. */
  isBanned(ip: string): boolean {
    return this.bans.has(ip);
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
    const free = this.soundOrder.find((i) => !used.has(i));
    this.sounds[key] = free ?? this.soundOrder[Object.keys(this.sounds).length % this.soundOrder.length];
  }

  // ---------- colours and emoji ----------

  /**
   * Give a team/player a colour and emoji: what they picked, else the first nobody uses.
   * Teammates share the look of whoever joined the team first.
   */
  private assignLook(p: Player, wanted?: { color?: unknown; emoji?: unknown }, mayChange = false) {
    const live = new Set([...this.players.values()].map((x) => this.soundKey(x)));
    for (const k of Object.keys(this.looks)) if (!live.has(k)) delete this.looks[k];
    const key = this.soundKey(p);
    const okColor = isIndex(wanted?.color, COLORS.length), okEmoji = isIndex(wanted?.emoji, EMOJIS.length);
    const cur = this.looks[key];
    if (cur) {
      // A teamless player owns their look; a team's look changes only when its captain says so.
      if (key.startsWith("p:") || mayChange) {
        if (okColor) cur.color = wanted!.color as number;
        if (okEmoji) cur.emoji = wanted!.emoji as number;
      }
      return;
    }
    const used = Object.values(this.looks);
    const firstFree = (n: number, taken: Set<number>) => {
      for (let i = 0; i < n; i++) if (!taken.has(i)) return i;
      return used.length % n;
    };
    this.looks[key] = {
      color: okColor ? (wanted!.color as number) : firstFree(COLORS.length, new Set(used.map((l) => l.color))),
      emoji: okEmoji ? (wanted!.emoji as number) : firstFree(EMOJIS.length, new Set(used.map((l) => l.emoji))),
    };
  }

  // ---------- team captains ----------

  /** The team's captain: whoever joined that team first (and is still in the game). */
  captainOf(p: Player): Player | null {
    if (!p.team) return null;
    const key = p.team.toLowerCase();
    let cap: Player | null = null;
    for (const q of this.players.values()) {
      if (q.team && q.team.toLowerCase() === key && (!cap || q.teamSince < cap.teamSince)) cap = q;
    }
    return cap;
  }

  /** Change a player's team, remembering when they joined it. */
  private setTeam(p: Player, team: string) {
    if (team.toLowerCase() !== p.team.toLowerCase()) p.teamSince = ++teamClock;
    p.team = team;
  }

  /** Teamless players are their own captain. */
  isCaptain(p: Player): boolean {
    return !p.team || this.captainOf(p)?.id === p.id;
  }

  /**
   * A player edits their profile from their phone. Anyone can change their name or switch team;
   * the captain can also rename the team (for every teammate) and change its colour and emoji.
   */
  updateProfile(p: Player, a: Record<string, unknown>) {
    const name = cleanName(a.name);
    if (name) p.name = name;
    if (typeof a.team === "string") {
      const team = cleanName(a.team);
      const oldKey = this.soundKey(p);
      if (p.team && team && this.isCaptain(p)) {
        // Captain renames the team: everyone moves, keeping the team's sound and look
        // (unless they are joining a team that already exists, which keeps its own).
        const members = [...this.players.values()].filter((q) => q.team && q.team.toLowerCase() === p.team.toLowerCase());
        const newKey = "t:" + team.toLowerCase();
        const taken = newKey !== oldKey && [...this.players.values()].some((q) => !members.includes(q) && this.soundKey(q) === newKey);
        for (const m of members) m.team = team;
        if (newKey !== oldKey && !taken) {
          if (this.sounds[oldKey] != null) this.sounds[newKey] = this.sounds[oldKey];
          if (this.looks[oldKey]) this.looks[newKey] = this.looks[oldKey];
        }
      } else {
        this.setTeam(p, team); // switch team, join one, or leave it
      }
    }
    this.assignSound(p);
    this.assignLook(p, { color: a.color, emoji: a.emoji }, this.isCaptain(p));
    this.broadcast();
  }

  lookOf(p: Player): Look {
    return this.looks[this.soundKey(p)] ?? { color: 0, emoji: 0 };
  }

  // ---------- stats ----------

  /** Count a buzz that made the queue, and how fast it was. */
  private recordBuzz(q: JudgedBuzz) {
    const p = this.players.get(q.playerId);
    if (!p) return;
    p.stats.buzzes++;
    const r = this.openAt ? q.t - this.openAt : -1;
    if (r >= 0 && r < 60_000) {
      p.stats.reactSum += r;
      p.stats.reactN++;
      if (p.stats.fastest == null || r < p.stats.fastest) p.stats.fastest = r;
    }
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
      this.recordBuzz(j);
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
    for (const q of this.queue) this.recordBuzz(q);
    const w = this.players.get(this.queue[0].playerId);
    if (w) w.stats.wins++;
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
        if (this.questions.length) {
          this.qIndex = Math.min(this.qIndex + 1, this.questions.length);
          this.revealed = false;
        }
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
        p.stats.correct++;
        this.addLog(`${p.name} correct (+${this.settings.points})`);
        this.clearTimer();
        this.clearAnswerTimer();
        this.phase = "locked";
        break;
      }
      case "wrong": {
        const p = this.players.get(a.id)!;
        p.score -= this.settings.wrongPenalty;
        p.stats.wrong++;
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
          if (typeof a.team === "string") this.setTeam(p, cleanName(a.team));
          this.assignSound(p);
          this.assignLook(p, { color: a.color, emoji: a.emoji });
        }
        break;
      }
      case "kick": {
        const p = this.players.get(a.id)!;
        const wasHead = this.queue[0]?.playerId === p.id;
        // Remove: they may join again. Block: this device stays out until the host unblocks it.
        const block = a.block === true && !!p.ip;
        p.send?.({ type: "kicked", blocked: block });
        this.players.delete(p.id);
        this.queue = this.queue.filter((q) => q.playerId !== p.id);
        if (block) this.bans.set(p.ip, { name: p.name, at: Date.now() });
        this.addLog(`${p.name} ${block ? "blocked" : "removed"}`);
        if (wasHead && this.phase === "answering") {
          if (this.queue.length) this.startAnswerTimer();
          else {
            this.clearAnswerTimer();
            this.phase = "locked";
          }
        }
        break;
      }
      case "unblock":
        if (typeof a.ip === "string" && this.bans.has(a.ip)) {
          this.addLog(`${this.bans.get(a.ip)!.name} unblocked`);
          this.bans.delete(a.ip);
        }
        break;
      case "resetScores":
        for (const p of this.players.values()) {
          p.score = 0;
          p.stats = newStats();
        }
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
      case "question":
        // Jump to a question without starting a new round (host's back/forward).
        if (Number.isInteger(a.i) && this.questions.length) {
          this.qIndex = Math.max(-1, Math.min(a.i, this.questions.length));
          this.revealed = false;
        }
        break;
      case "reveal":
        if (this.questions[this.qIndex]) this.revealed = typeof a.on === "boolean" ? a.on : !this.revealed;
        break;
      case "clearQuestions":
        this.questions = [];
        this.qIndex = -1;
        this.revealed = false;
        break;
      case "podium":
        this.podium = typeof a.on === "boolean" ? a.on : !this.podium;
        if (this.podium) this.addLog("Showing results");
        break;
      case "newGame":
        for (const p of this.players.values()) p.send?.({ type: "newGame" });
        this.players.clear();
        this.clearRound();
        this.round = 0;
        this.phase = "locked";
        this.log = [];
        this.sounds = {};
        this.looks = {};
        this.qIndex = -1;
        this.revealed = false;
        this.podium = false;
        this.undoStack = []; // blocked devices stay blocked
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
    if (op === "kick") return `${a.block === true ? "block" : "remove"} ${p.name}`;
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
        if (sp.teamSince != null) p.teamSince = sp.teamSince;
        if (sp.stats) p.stats = { ...sp.stats };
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

  // ---------- questions ----------

  /** Replace the question list from pasted or uploaded text. Returns how many were read. */
  setQuestions(text: string): number {
    this.questions = parseQuestions(text);
    this.qIndex = -1;
    this.revealed = false;
    this.addLog(`Loaded ${this.questions.length} question${this.questions.length === 1 ? "" : "s"}`);
    this.broadcast();
    return this.questions.length;
  }

  private questionView() {
    const n = this.questions.length;
    if (!n) return null;
    const cur = this.questions[this.qIndex];
    return {
      n: this.qIndex + 1,
      total: n,
      q: cur?.q ?? null,
      a: cur?.a ?? null,
      revealed: this.revealed,
      done: this.qIndex >= n,
      next: this.questions[this.qIndex + 1]?.q ?? null,
    };
  }

  // ---------- results ----------

  /** Final standings (teams, or players when nobody has a team) and the awards. */
  results() {
    const ps = [...this.players.values()];
    const groups = new Map<string, { key: string; name: string; score: number; correct: number; members: string[]; look: Look }>();
    for (const p of ps) {
      const key = this.soundKey(p);
      let g = groups.get(key);
      if (!g) groups.set(key, (g = { key, name: p.team || p.name, score: 0, correct: 0, members: [], look: this.lookOf(p) }));
      g.score += p.score;
      g.correct += p.stats.correct;
      g.members.push(p.name);
    }
    const sorted = [...groups.values()].sort((a, b) => b.score - a.score || b.correct - a.correct || a.name.localeCompare(b.name));
    const standings = sorted.map((g, i) => {
      // Equal scores share a place (1, 2, 2, 4).
      const place = sorted.findIndex((x) => x.score === g.score) + 1;
      return { key: g.key, name: g.name, score: g.score, place, members: g.members.length > 1 || g.key.startsWith("t:") ? g.members : [], ...g.look, i };
    });

    const sec = (ms: number) => `${(ms / 1000).toFixed(2)} s`;
    const who = (p: Player) => ({ name: p.name, team: p.team, ...this.lookOf(p) });
    const best = <T>(list: Player[], score: (p: Player) => T, better: (a: T, b: T) => boolean) => {
      let top: Player | null = null, topV: T | null = null;
      for (const p of list) {
        const v = score(p);
        if (topV === null || better(v, topV)) { top = p; topV = v; }
      }
      return top ? { p: top, v: topV as T } : null;
    };
    const awards: { id: string; title: string; detail: string; name: string; team: string; color: number; emoji: number }[] = [];
    const add = (id: string, title: string, r: { p: Player } | null, detail: (p: Player) => string) => {
      if (r) awards.push({ id, title, detail: detail(r.p), ...who(r.p) });
    };
    add("fastest", "Fastest finger", best(ps.filter((p) => p.stats.reactN >= 3), (p) => p.stats.reactSum / p.stats.reactN, (a, b) => a < b),
      (p) => `average buzz ${sec(p.stats.reactSum / p.stats.reactN)}`);
    add("lightning", "Lightning reflexes", best(ps.filter((p) => p.stats.fastest != null), (p) => p.stats.fastest!, (a, b) => a < b),
      (p) => `one buzz in ${sec(p.stats.fastest!)}`);
    add("sharp", "Sharpshooter", best(ps.filter((p) => p.stats.correct + p.stats.wrong >= 3),
      (p) => [p.stats.correct / (p.stats.correct + p.stats.wrong), p.stats.correct] as [number, number],
      (a, b) => a[0] > b[0] || (a[0] === b[0] && a[1] > b[1])),
      (p) => `${p.stats.correct} of ${p.stats.correct + p.stats.wrong} right`);
    add("trigger", "Trigger happy", best(ps.filter((p) => p.stats.wrong >= 2), (p) => p.stats.wrong, (a, b) => a > b),
      (p) => `${p.stats.wrong} wrong answers`);
    add("addict", "Buzz addict", best(ps.filter((p) => p.stats.buzzes >= 5), (p) => p.stats.buzzes, (a, b) => a > b),
      (p) => `${p.stats.buzzes} buzzes`);
    return { standings, awards };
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
      looks: this.looks,
      questions: this.questions,
      qIndex: this.qIndex,
      revealed: this.revealed,
      blocked: [...this.bans].map(([ip, b]) => ({ ip, name: b.name })),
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
        stats: cleanStats(sp.stats),
        teamSince: Number.isFinite(sp.teamSince) ? sp.teamSince : undefined,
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
    if (Array.isArray(d.blocked)) {
      for (const b of d.blocked.slice(0, 200)) {
        if (b && typeof b.ip === "string" && b.ip) this.bans.set(b.ip.slice(0, 64), { name: cleanName(b.name) || "?", at: 0 });
      }
    }
    if (d.looks && typeof d.looks === "object") {
      for (const [k, v] of Object.entries(d.looks as Record<string, any>)) {
        if (v && isIndex(v.color, COLORS.length) && isIndex(v.emoji, EMOJIS.length)) this.looks[k] = { color: v.color, emoji: v.emoji };
      }
    }
    if (Array.isArray(d.questions)) {
      this.questions = d.questions.slice(0, MAX_QUESTIONS)
        .filter((x: any) => x && typeof x.q === "string" && x.q.trim())
        .map((x: any) => ({ q: cleanText(x.q, 400), a: typeof x.a === "string" ? cleanText(x.a, 200) : "" }));
      if (Number.isInteger(d.qIndex)) this.qIndex = Math.max(-1, Math.min(d.qIndex, this.questions.length));
      this.revealed = d.revealed === true && !!this.questions[this.qIndex];
    }
    for (const p of this.players.values()) {
      this.assignSound(p);
      this.assignLook(p);
    }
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
    const lookOf = (id: string) => {
      const p = this.players.get(id);
      return p ? this.lookOf(p) : { color: 0, emoji: 0 };
    };
    const soundOf = (id: string) => {
      const p = this.players.get(id);
      return p ? this.sounds[this.soundKey(p)] ?? 0 : 0;
    };
    return {
      missingSounds: this.missingSounds,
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
      question: this.questionView(),
      blocked: [...this.bans].map(([ip, b]) => ({ ip, name: b.name })),
      results: this.podium ? this.results() : null,
      queue: this.queue.map((q) => ({
        id: q.playerId,
        name: this.players.get(q.playerId)?.name ?? "?",
        team: this.players.get(q.playerId)?.team ?? "",
        gapMs: first ? q.t - first.t : 0,
        source: q.source,
        sound: soundOf(q.playerId),
        ...lookOf(q.playerId),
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
        captain: !!p.team && this.isCaptain(p),
        ...this.lookOf(p),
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
    const results = this.podium ? this.results() : null;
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
        captain: this.isCaptain(p),
        captainName: this.captainOf(p)?.name ?? null,
        winner: winner ? winner.name : null,
        ...this.lookOf(p),
        podium: results ? { place: results.standings.find((s) => s.key === this.soundKey(p))?.place ?? null, of: results.standings.length } : null,
      });
    }
    this.onChange?.();
  }
}

function makePlayer(s: SavedPlayer): Player {
  // Restored players keep their order; anyone joining later comes after them.
  if (Number.isFinite(s.teamSince)) teamClock = Math.max(teamClock, s.teamSince!);
  return {
    ...s,
    send: null,
    connected: false,
    rtt: 0,
    rttSamples: [],
    clientStats: { rtt: null, jitter: null, err: null, synced: false },
    lockedUntil: 0,
    stats: s.stats ? { ...s.stats } : newStats(),
    teamSince: Number.isFinite(s.teamSince) ? s.teamSince! : ++teamClock,
  };
}

/** Orders team joins (see Player.teamSince). */
let teamClock = 0;

function savePlayer(p: Player): SavedPlayer {
  return { id: p.id, token: p.token, ip: p.ip, name: p.name, team: p.team, score: p.score, stats: { ...p.stats }, teamSince: p.teamSince };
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

function isIndex(x: unknown, n: number): x is number {
  return Number.isInteger(x) && (x as number) >= 0 && (x as number) < n;
}

function cleanStats(x: any): Stats {
  const s = newStats();
  if (!x || typeof x !== "object") return s;
  for (const k of ["buzzes", "wins", "correct", "wrong", "reactSum", "reactN"] as const) {
    if (Number.isFinite(x[k]) && x[k] >= 0) s[k] = x[k];
  }
  if (Number.isFinite(x.fastest) && x.fastest >= 0) s.fastest = x.fastest;
  return s;
}

/** Strip control and direction-changing characters, and limit length. */
function cleanText(s: string, max: number): string {
  return s.replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
}

/** Split one CSV line into fields ("quoted, with commas" and "" escapes supported). */
function csvFields(line: string): string[] {
  const out: string[] = [];
  let cur = "", q = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) {
      if (c === '"' && line[i + 1] === '"') { cur += '"'; i++; }
      else if (c === '"') q = false;
      else cur += c;
    } else if (c === '"' && !cur.trim()) { cur = ""; q = true; }
    else if (c === ",") { out.push(cur); cur = ""; }
    else cur += c;
  }
  out.push(cur);
  return out;
}

/**
 * Read a question list. One question per line, answer after a tab, a "|" or a comma (CSV).
 * Blank lines, lines starting with #, and a "Question, Answer" header are skipped.
 */
export function parseQuestions(text: string): Question[] {
  const out: Question[] = [];
  let first = true;
  for (const raw of String(text).replace(/^\uFEFF/, "").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    let q: string, a = "";
    if (line.includes("\t")) [q, a = ""] = line.split("\t");
    else if (line.includes("|")) { const i = line.lastIndexOf("|"); q = line.slice(0, i); a = line.slice(i + 1); }
    else if (line.includes(",")) {
      const f = csvFields(line);
      q = f.length > 2 && !line.startsWith('"') ? f.slice(0, -1).join(",") : f[0];
      a = f.length > 2 && !line.startsWith('"') ? f.at(-1)! : f[1] ?? "";
    } else q = line;
    q = cleanText(q, 400);
    a = cleanText(a, 200);
    if (!q) continue;
    const header = first && /^(questions?|q)$/i.test(q) && /^(answers?|a)$/i.test(a);
    first = false;
    if (header) continue;
    out.push({ q, a });
    if (out.length >= MAX_QUESTIONS) break;
  }
  return out;
}
