// Tests for save/restore, team buzzing, team sounds, the answer timer, undo and the Wi-Fi QR.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import WebSocket from "ws";
import { Game, SOUND_COUNT, MAX_QUESTIONS, parseQuestions, wifiQrText } from "../server/game.ts";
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
  assert.equal(g.hostView().blocked.length, 0, "removing does not block");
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

// ---------- team colours and emoji ----------

test("players pick a colour and emoji; teammates share the team's; bad picks get a free one", () => {
  const g = new Game(now);
  const join = (name: string, team: string, look?: any) => g.join(undefined, name, team, () => {}, "", look)!;
  const a1 = join("Ann", "Owls", { color: 3, emoji: 5 });
  const a2 = join("Abe", "owls", { color: 7, emoji: 1 });
  assert.deepEqual(g.lookOf(a1), { color: 3, emoji: 5 });
  assert.deepEqual(g.lookOf(a2), { color: 3, emoji: 5 }, "teammate keeps the team's look");
  const b = join("Bea", "", { color: 99, emoji: "x" });
  assert.notEqual(g.lookOf(b).color, 3, "invalid pick replaced by an unused colour");
  assert.notEqual(g.lookOf(b).emoji, 5);
  const c = join("Cy", "");
  assert.notDeepEqual(g.lookOf(c), g.lookOf(b));
  // Saved and restored with the game.
  const g2 = new Game(now);
  g2.restore(JSON.parse(JSON.stringify(g.toJSON())));
  assert.deepEqual(g2.lookOf(g2.players.get(a1.id)!), { color: 3, emoji: 5 });
  g.dispose(); g2.dispose();
});

// ---------- questions ----------

test("question lists are read from pipes, tabs and CSV, skipping headers and comments", () => {
  const qs = parseQuestions([
    "﻿Question,Answer",
    "# round 1",
    "Capital of France? | Paris",
    "",
    "Largest planet?\tJupiter",
    '"Name two primes, please",2 and 3',
    "What is 1,000 plus 1,1001",
    "Just a question",
    "Bad ‮flip <b>",
  ].join("\r\n"));
  assert.deepEqual(qs, [
    { q: "Capital of France?", a: "Paris" },
    { q: "Largest planet?", a: "Jupiter" },
    { q: "Name two primes, please", a: "2 and 3" },
    { q: "What is 1,000 plus 1", a: "1001" },
    { q: "Just a question", a: "" },
    { q: "Bad flip <b>", a: "" },
  ]);
  assert.equal(parseQuestions("q\n".repeat(MAX_QUESTIONS + 50)).length, MAX_QUESTIONS);
});

test("Next question walks the list; reveal, back/forward, new game and saving work", () => {
  const { g, add } = newGame();
  add("Ann");
  const hv = () => g.hostView().question!;
  assert.equal(g.hostView().question, null);
  g.setQuestions("One? | 1\nTwo? | 2");
  assert.equal(hv().q, null);
  assert.equal(hv().next, "One?");
  g.action("reset");
  assert.equal(hv().q, "One?");
  assert.equal(hv().revealed, false);
  g.action("reveal");
  assert.equal(hv().revealed, true);
  g.action("reset");
  assert.deepEqual([hv().n, hv().q, hv().revealed], [2, "Two?", false]);
  g.action("reset");
  assert.equal(hv().done, true);
  g.action("question", { i: 0 });
  assert.equal(hv().q, "One?");
  const g2 = new Game(now);
  g2.restore(JSON.parse(JSON.stringify(g.toJSON())));
  assert.equal(g2.hostView().question!.q, "One?");
  g.action("newGame");
  assert.deepEqual([hv().n, hv().total], [0, 2], "new game keeps the list but starts it again");
  g.dispose(); g2.dispose();
});

test("the host can upload questions from the laptop only", async () => {
  const dir = mkdtempSync(join(tmpdir(), "buzzer-q-"));
  const srv = await startServer({ port: 0, quiet: true, dataFile: join(dir, "game.json") });
  const url = `http://127.0.0.1:${srv.port}/host/questions`;
  try {
    let r: Response | null = await fetch(url, { method: "POST", body: "A? | a\nB? | b" });
    assert.equal(r.status, 200);
    assert.deepEqual(await r.json(), { count: 2 });
    assert.equal(srv.game.questions.length, 2);
    r = await fetch(url, { method: "POST", body: "Evil? | x", headers: { origin: "http://evil.example" } });
    assert.equal(r.status, 403);
    await r.arrayBuffer();
    r = await fetch(url, { method: "POST", body: "x".repeat(300 * 1024) }).catch(() => null);
    if (r) { assert.equal(r.status, 413); await r.arrayBuffer().catch(() => {}); }
    assert.equal(srv.game.questions.length, 2, "rejected uploads change nothing");
  } finally {
    await srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------- stats, podium and awards ----------

test("the podium ranks teams and hands out awards from what happened", async () => {
  const { g, add, last } = newGame();
  const ann = add("Ann", "Owls"), bea = add("Bea", "Bats"), cy = add("Cy", "Bats");
  for (let i = 0; i < 3; i++) {
    g.action("reset");
    await sleep(30);
    tap(g, ann, 5);
    tap(g, bea, 0);
    await sleep(SETTLE);
    g.action(i < 2 ? "correct" : "wrong", { id: ann.id });
  }
  g.action("reset");
  await sleep(30);
  tap(g, cy, 0);
  await sleep(SETTLE);
  g.action("wrong", { id: cy.id });
  g.action("reset");
  await sleep(30);
  tap(g, cy, 0);
  await sleep(SETTLE);
  g.action("wrong", { id: cy.id });

  assert.equal(ann.stats.buzzes, 3);
  assert.equal(ann.stats.wins, 3);
  assert.equal(ann.stats.correct, 2);
  assert.equal(ann.stats.reactN, 3);
  assert.ok(ann.stats.fastest! >= 0 && ann.stats.fastest! < 100);

  g.action("podium", { on: true });
  const r = g.hostView().results!;
  assert.deepEqual(r.standings.map((s) => [s.name, s.score, s.place]), [["Owls", 20, 1], ["Bats", 0, 2]]);
  assert.deepEqual(r.standings[1].members, ["Bea", "Cy"]);
  const award = (id: string) => r.awards.find((a) => a.id === id)?.name;
  assert.equal(award("fastest"), "Ann");
  assert.equal(award("sharp"), "Ann");
  assert.equal(award("trigger"), "Cy");
  assert.equal(last(cy.id).podium.place, 2, "phones are told their final place");

  // Undo puts the stats back too; reset scores clears them.
  g.action("podium", { on: false });
  g.action("undo");
  assert.equal(cy.stats.wrong, 1);
  g.action("resetScores");
  assert.equal(ann.stats.buzzes, 0);
  g.dispose();
});

// ---------- remove vs block ----------

test("removed players may rejoin; blocked phones stay out until unblocked, even after a restart", () => {
  const g = new Game(now);
  const inbox: any[] = [];
  const join = (name: string, ip: string) => g.join(undefined, name, "", (m) => inbox.push(m), ip);
  const a = join("Ann", "10.0.0.5")!, b = join("Bob", "10.0.0.6")!;

  g.action("kick", { id: a.id });
  assert.deepEqual(inbox.filter((m) => m.type === "kicked").at(-1), { type: "kicked", blocked: false });
  assert.equal(g.isBanned("10.0.0.5"), false);
  assert.ok(join("Ann", "10.0.0.5"), "a removed player can join again");

  g.action("kick", { id: b.id, block: true });
  assert.deepEqual(inbox.filter((m) => m.type === "kicked").at(-1), { type: "kicked", blocked: true });
  assert.equal(g.isBanned("10.0.0.6"), true);
  assert.deepEqual(g.hostView().blocked, [{ ip: "10.0.0.6", name: "Bob" }]);
  assert.equal(g.hostView().undo, "block Bob");

  const g2 = new Game(now);
  g2.restore(JSON.parse(JSON.stringify(g.toJSON())));
  assert.equal(g2.isBanned("10.0.0.6"), true, "block survives a restart");
  g2.action("newGame");
  assert.equal(g2.isBanned("10.0.0.6"), true, "and a new game");
  g2.action("unblock", { ip: "10.0.0.6" });
  assert.equal(g2.isBanned("10.0.0.6"), false);

  g.action("undo");
  assert.equal(g.isBanned("10.0.0.6"), false, "undo lifts the block");
  assert.ok(g.players.has(b.id));
  g.dispose(); g2.dispose();
});

// ---------- editing after joining; team captains ----------

test("the first player on a team is captain and controls its name, colour and emoji", () => {
  const { g, add, last } = newGame();
  const ann = add("Ann", "Owls"), abe = add("Abe", "owls"), bea = add("Bea", "Bats");
  assert.equal(g.isCaptain(ann), true);
  assert.equal(g.isCaptain(abe), false);
  assert.equal(last(abe.id).captainName, "Ann");
  const owlLook = { ...g.lookOf(ann) };
  const owlSound = g.sounds[g.soundKey(ann)];

  // A teammate can rename themselves, but not change the team's look.
  g.updateProfile(abe, { name: "Abraham", team: "Owls", color: 9, emoji: 23 });
  assert.equal(abe.name, "Abraham");
  assert.deepEqual(g.lookOf(ann), owlLook, "only the captain changes the team look");

  // The captain can.
  g.updateProfile(ann, { name: "Ann", team: "Owls", color: 9, emoji: 23 });
  assert.deepEqual(g.lookOf(abe), { color: 9, emoji: 23 });

  // Captain renames the team: everyone moves, keeping the team's sound and look.
  g.updateProfile(ann, { name: "Ann", team: "Night Owls", color: 9, emoji: 23 });
  assert.equal(abe.team, "Night Owls");
  assert.equal(last(abe.id).team, "Night Owls", "teammates' phones are told");
  assert.equal(g.sounds[g.soundKey(abe)], owlSound);
  assert.deepEqual(g.lookOf(abe), { color: 9, emoji: 23 });

  // A non-captain switching team just moves themselves.
  g.updateProfile(abe, { name: "Abraham", team: "Bats" });
  assert.equal(ann.team, "Night Owls");
  assert.equal(abe.team, "Bats");
  assert.equal(g.isCaptain(abe), false, "Bea joined Bats first");
  assert.equal(g.isCaptain(bea), true);

  // When the captain leaves, the next teammate to have joined takes over.
  g.action("kick", { id: bea.id });
  assert.equal(g.isCaptain(abe), true);

  // Teamless players own their look.
  g.updateProfile(ann, { name: "Ann", team: "", color: 2, emoji: 4 });
  assert.equal(g.isCaptain(ann), true);
  assert.deepEqual(g.lookOf(ann), { color: 2, emoji: 4 });
  g.dispose();
});

test("captains are kept after a restart, ahead of anyone who joins later", () => {
  const g = new Game(now);
  const ann = g.join(undefined, "Ann", "Owls", () => {})!;
  g.join(undefined, "Abe", "Owls", () => {});
  const saved = JSON.parse(JSON.stringify(g.toJSON()));
  const g2 = new Game(now);
  g2.restore(saved);
  const late = g2.join(undefined, "Zed", "Owls", () => {})!;
  assert.equal(g2.captainOf(late)?.id, ann.id);
  g.dispose(); g2.dispose();
});

test("new teams get sounds whose clips are present before ones that would only beep", () => {
  const g = new Game(now);
  g.soundOrder = [10, 11, 0, 1];
  const a = g.join(undefined, "A", "Reds", () => {})!;
  const b = g.join(undefined, "B", "Blues", () => {})!;
  const c = g.join(undefined, "C", "Greens", () => {})!;
  assert.deepEqual([a, b, c].map((p) => g.sounds[g.soundKey(p)]), [10, 11, 0]);
  g.dispose();
});
