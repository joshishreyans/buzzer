// Tests for save/restore, team buzzing, team sounds, the answer timer, undo and the Wi-Fi QR.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import WebSocket from "ws";
import { Game, SOUND_COUNT, wifiQrText } from "../server/game.ts";
import { startServer } from "../server/index.ts";
import { SOUNDS } from "../client/sounds.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const now = () => performance.now();

function newGame() {
  const g = new Game(now);
  const inbox = new Map<string, any[]>();
  const add = (name: string, team = "") => {
    const box: any[] = [];
    const p = g.join(undefined, name, team, (m) => box.push(m))!;
    inbox.set(p.id, box);
    return p;
  };
  /** Last state message a player received. */
  const last = (id: string) => inbox.get(id)!.filter((m) => m.type === "state").at(-1);
  return { g, add, last };
}
/** Tap `msAgo` milliseconds ago (synced clock), well inside the allowed window. */
const tap = (g: Game, p: any, msAgo = 0) => g.buzz(p, now() - msAgo, true);
const SETTLE = 200; // longer than the 150 ms maximum settle window

test("one buzz per team: the earliest teammate wins, a wrong answer puts the whole team out", async () => {
  const { g, add, last } = newGame();
  g.action("settings", { teamBuzz: true });
  const a1 = add("Ann", "Owls"), a2 = add("Abe", "owls"), b = add("Bea", "Bats");
  g.action("reset");
  tap(g, a2, 5); // later tap...
  tap(g, a1, 30); // ...arrives second but tapped first
  tap(g, b, 10);
  await sleep(SETTLE);
  assert.deepEqual(g.queue.map((q) => q.playerId), [a1.id, b.id]);
  assert.equal(last(a2.id).teammate, "Ann");

  tap(g, a2); // teammate can't join the queue once it's decided
  assert.equal(g.queue.length, 2);

  g.action("wrong", { id: a1.id });
  assert.equal(last(a2.id).excluded, true, "teammate is out too");
  assert.deepEqual(g.queue.map((q) => q.playerId), [b.id]);
  g.dispose();
});

test("without the team rule teammates buzz separately", async () => {
  const { g, add } = newGame();
  const a1 = add("Ann", "Owls"), a2 = add("Abe", "Owls");
  g.action("reset");
  tap(g, a1, 20);
  tap(g, a2, 10);
  await sleep(SETTLE);
  assert.equal(g.queue.length, 2);
  g.dispose();
});

test("teams get different sounds, teammates share one, and the host can change it", () => {
  const { g, add } = newGame();
  const a1 = add("Ann", "Owls"), a2 = add("Abe", "Owls"), b = add("Bea", "Bats"), c = add("Cy");
  const s = (p: any) => g.sounds[g.soundKey(p)];
  assert.equal(s(a1), s(a2));
  assert.equal(new Set([s(a1), s(b), s(c)]).size, 3);
  const before = s(b);
  g.action("cycleSound", { key: g.soundKey(b) });
  assert.equal(s(b), (before + 1) % SOUND_COUNT);
  const last = SOUND_COUNT - 1;
  g.action("setSound", { key: g.soundKey(b), sound: last });
  assert.equal(s(b), last);
  g.action("setSound", { key: g.soundKey(b), sound: SOUND_COUNT });
  assert.equal(s(b), last, "out-of-range sound ignored");
});

test("sound clips that are present are real MP3s and are served; missing ones 404", async () => {
  assert.equal(SOUNDS.length, SOUND_COUNT);
  assert.equal(new Set(SOUNDS.map((s) => s.file)).size, SOUNDS.length, "no duplicate files");
  const dir = mkdtempSync(join(tmpdir(), "buzzer-snd-"));
  const srv = await startServer({ port: 0, quiet: true, dataFile: join(dir, "game.json") });
  try {
    for (const s of SOUNDS) {
      const path = join(import.meta.dirname, "..", "client", "sounds", s.file);
      if (!existsSync(path)) {
        // Clips are kept out of git, so CI has none: the server must just say 404.
        const r = await fetch(`http://127.0.0.1:${srv.port}/client/sounds/${s.file}`);
        assert.equal(r.status, 404, s.file);
        await r.arrayBuffer();
        continue;
      }
      const file = readFileSync(path);
      assert.ok(file.length > 1000 && file.length < 1_500_000, s.file + " size");
      const head = file.subarray(0, 3);
      assert.ok(head.toString("latin1") === "ID3" || (head[0] === 0xff && (head[1] & 0xe0) === 0xe0), s.file + " is MP3");
      const r = await fetch(`http://127.0.0.1:${srv.port}/client/sounds/${s.file}`);
      assert.equal(r.status, 200, s.file);
      assert.equal(r.headers.get("content-type"), "audio/mpeg");
      await r.arrayBuffer();
    }
  } finally {
    await srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("answer timer: counts down for the winner, then flags time's up", async () => {
  const { g, add, last } = newGame();
  g.action("settings", { answerSec: 0.25 });
  const a = add("Ann");
  g.action("reset");
  tap(g, a, 5);
  await sleep(SETTLE);
  assert.ok(g.answerEndsAt > now(), "timer running");
  assert.ok(last(a.id).answerEndsAt > 0, "phone told when it ends");
  await sleep(300);
  assert.equal(g.timeUp, true);
  assert.equal(g.phase, "answering", "without auto-wrong the host decides");
  g.action("correct", { id: a.id });
  assert.equal(g.answerEndsAt, 0);
  g.dispose();
});

test("answer timer with auto-wrong passes to the next player, who gets a fresh clock", async () => {
  const { g, add } = newGame();
  g.action("settings", { answerSec: 0.25, autoWrong: true });
  const a = add("Ann"), b = add("Bea");
  g.action("reset");
  tap(g, a, 30);
  tap(g, b, 10);
  await sleep(SETTLE);
  await sleep(300);
  assert.ok(g.excluded.has(a.id));
  assert.equal(g.queue[0].playerId, b.id);
  assert.ok(g.answerEndsAt > now());
  g.dispose();
});

test("undo reverses correct, wrong, score edits and removals", async () => {
  const { g, add } = newGame();
  const a = add("Ann"), b = add("Bea");
  g.action("reset");
  tap(g, a, 5);
  await sleep(SETTLE);

  g.action("correct", { id: a.id });
  assert.equal(a.score, 10);
  assert.equal(g.hostView().undo, "Ann correct");
  g.action("undo");
  assert.equal(a.score, 0);
  assert.equal(g.phase, "answering", "back to the question");
  assert.equal(g.queue[0].playerId, a.id);

  g.action("wrong", { id: a.id });
  g.action("undo");
  assert.ok(!g.excluded.has(a.id));

  g.action("setScore", { id: b.id, score: 42 });
  g.action("kick", { id: b.id });
  assert.ok(!g.players.has(b.id));
  assert.ok(g.isBanned(b.ip) || !b.ip);
  g.action("undo");
  assert.equal(g.players.get(b.id)?.score, 42, "removed player is back with their score");
  g.action("undo");
  assert.equal(g.players.get(b.id)?.score, 0);
  assert.equal(g.hostView().undo, null);
  g.dispose();
});

test("undo after moving to the next question restores scores only", async () => {
  const { g, add } = newGame();
  const a = add("Ann");
  g.action("reset");
  tap(g, a, 5);
  await sleep(SETTLE);
  g.action("correct", { id: a.id });
  g.action("reset");
  g.action("undo");
  assert.equal(a.score, 0);
  assert.equal(g.phase, "open", "the new question stays as it is");
  assert.equal(g.queue.length, 0);
  g.dispose();
});

test("Wi-Fi QR text follows the standard format and escapes special characters", async () => {
  assert.equal(wifiQrText({ ssid: "Quiz;Night", password: 'p:a"ss\\', security: "WPA" }), 'WIFI:T:WPA;S:Quiz\\;Night;P:p\\:a\\"ss\\\\;;');
  assert.equal(wifiQrText({ ssid: "Open", password: "", security: "nopass" }), "WIFI:T:nopass;S:Open;;");
  const { g } = newGame();
  g.qr = async (t) => `<svg>${t}</svg>`;
  g.action("setWifi", { ssid: "Quiz", password: "secret123" });
  await sleep(10);
  assert.equal(g.hostView().wifiQrSvg, "<svg>WIFI:T:WPA;S:Quiz;P:secret123;;</svg>");
  g.action("setWifi", { ssid: "" });
  assert.equal(g.hostView().wifi, null);
});

test("new game removes players and scores but keeps settings and Wi-Fi", () => {
  const { g, add } = newGame();
  const got: any[] = [];
  g.join(undefined, "Ann", "", (m) => got.push(m));
  add("Bea");
  g.action("settings", { points: 5 });
  g.action("setWifi", { ssid: "Quiz", password: "" });
  g.action("newGame");
  assert.equal(g.players.size, 0);
  assert.equal(g.settings.points, 5);
  assert.equal(g.wifi?.ssid, "Quiz");
  assert.ok(got.some((m) => m.type === "newGame"), "phones are told to rejoin");
});

test("the game is saved to disk and resumed after a restart", async () => {
  const dir = mkdtempSync(join(tmpdir(), "buzzer-"));
  const file = join(dir, "game.json");
  try {
    let srv = await startServer({ port: 0, quiet: true, dataFile: file });
    const ws = new WebSocket(`ws://127.0.0.1:${srv.port}/`);
    const welcome = new Promise<any>((r) => ws.on("message", (d) => { const m = JSON.parse(String(d)); if (m.type === "welcome") r(m); }));
    await new Promise((r) => ws.on("open", r));
    ws.send(JSON.stringify({ type: "hello", role: "player", name: "Ann", team: "Owls" }));
    const { id, token } = await welcome;
    srv.game.action("setScore", { id, score: 30 });
    srv.game.action("settings", { answerSec: 7, teamBuzz: true });
    srv.game.action("setWifi", { ssid: "Quiz", password: "secret123" });
    ws.close();
    await srv.close(); // flushes the file

    const saved = JSON.parse(readFileSync(file, "utf8"));
    assert.equal(saved.players[0].score, 30);

    srv = await startServer({ port: 0, quiet: true, dataFile: file });
    const p = srv.game.players.get(id)!;
    assert.equal(p.score, 30);
    assert.equal(p.connected, false, "offline until the phone reconnects");
    assert.equal(srv.game.settings.answerSec, 7);
    assert.equal(srv.game.settings.teamBuzz, true);
    assert.equal(srv.game.wifi?.ssid, "Quiz");
    // The phone's saved token brings it back as the same player.
    const back = srv.game.join(token, "Ann", "Owls", () => {})!;
    assert.equal(back.id, id);
    assert.equal(back.score, 30);
    await srv.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a damaged save file is ignored", async () => {
  const dir = mkdtempSync(join(tmpdir(), "buzzer-"));
  const file = join(dir, "game.json");
  try {
    (await import("node:fs")).writeFileSync(file, "{not json");
    const srv = await startServer({ port: 0, quiet: true, dataFile: file });
    assert.equal(srv.game.players.size, 0);
    await srv.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
