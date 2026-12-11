// End-to-end simulation: real server, real WebSocket clients, injected network delay
// and skewed clocks. Checks the buzzer ranks by who tapped first, not who had the best ping.
import { test } from "node:test";
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import WebSocket from "ws";
import { startServer } from "../server/index.ts";
import { ClockSync } from "../shared/clock-sync.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface Sim {
  name: string;
  ws: WebSocket;
  sync: ClockSync;
  skew: number;
  local: () => number;
  delay: () => number;
  sendLater: (m: unknown) => void;
}

async function makeClient(port: number, name: string, oneWay: number, jitter: number): Promise<Sim> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/`);
  ws.on("open", () => {});
  const skew = (Math.random() - 0.5) * 1e7; // phone clock is unrelated to the laptop's
  const local = () => performance.now() + skew;
  const delay = () => oneWay + Math.random() * jitter;
  const sync = new ClockSync();
  const sendLater = (m: unknown) => setTimeout(() => ws.readyState === 1 && ws.send(JSON.stringify(m)), delay());
  ws.on("message", (raw) => {
    setTimeout(() => {
      const m = JSON.parse(String(raw));
      if (m.type === "pong") sync.addSample(m.t0, m.ts, local());
      if (m.type === "sp") sendLater({ type: "spr", ts: m.ts });
    }, delay());
  });
  await new Promise((r) => ws.once("open", r));
  ws.send(JSON.stringify({ type: "hello", role: "player", name, team: "" }));
  return { name, ws, sync, skew, local, delay, sendLater };
}

test("ranking follows tap order across very different pings", { timeout: 60000 }, async () => {
  const srv = await startServer({ port: 0, quiet: true });
  try {
    const host = new WebSocket(`ws://127.0.0.1:${srv.port}/`);
    await new Promise((r) => host.once("open", r));
    host.send(JSON.stringify({ type: "hello", role: "host" }));
    const act = (op: string, extra = {}) => host.send(JSON.stringify({ type: "action", op, ...extra }));

    // One-way latency 2–80 ms, jitter up to 12 ms each way: from great 5 GHz to a bad 2.4 GHz corner.
    const profiles = [2, 5, 10, 20, 35, 50, 65, 80];
    const clients: Sim[] = [];
    for (let i = 0; i < profiles.length; i++) clients.push(await makeClient(srv.port, `p${i}`, profiles[i], 12));

    // Warm up clock sync (phones ping every 250 ms in the app; faster here to keep the test short).
    const pinger = setInterval(() => {
      for (const c of clients) c.sendLater({ type: "ping", t0: c.local() });
    }, 60);
    await sleep(2200);
    for (const c of clients) c.sendLater({ type: "stats", synced: c.sync.synced });
    await sleep(200);

    let correctOurs = 0, correctArrival = 0;
    const ROUNDS = 12;
    const GAP = 20; // ms between consecutive true taps
    for (let round = 0; round < ROUNDS; round++) {
      act("reset");
      await sleep(150);
      // Random tap order; the slowest-network players often tap first.
      const order = [...clients].sort(() => Math.random() - 0.5);
      const arrivalOrder: string[] = [];
      order.forEach((c, k) => {
        setTimeout(() => {
          const tapLocal = c.local();
          const t = c.sync.toServer(tapLocal);
          const d = c.delay();
          setTimeout(() => {
            arrivalOrder.push(c.name);
            c.ws.send(JSON.stringify({ type: "buzz", t, synced: c.sync.synced }));
          }, d);
        }, k * GAP);
      });
      await sleep(order.length * GAP + 400);
      const ranked = srv.game.queue.map((q) => srv.game.players.get(q.playerId)!.name);
      const truth = order.map((c) => c.name);
      if (JSON.stringify(ranked) === JSON.stringify(truth)) correctOurs++;
      if (JSON.stringify(arrivalOrder) === JSON.stringify(truth)) correctArrival++;
      // Winner must always be right.
      assert.equal(ranked[0], truth[0], `round ${round}: winner ${ranked[0]} but ${truth[0]} tapped first`);
    }
    clearInterval(pinger);
    console.log(`  full order correct: synced ranking ${correctOurs}/${ROUNDS}, arrival-time ranking ${correctArrival}/${ROUNDS}`);
    assert.ok(correctOurs >= ROUNDS - 1, `synced ranking only fully correct ${correctOurs}/${ROUNDS}`);

    for (const c of clients) c.ws.close();
    host.close();
  } finally {
    await srv.close();
  }
});

test("armed mode: early tap is a false start, players unlock together", { timeout: 20000 }, async () => {
  const srv = await startServer({ port: 0, quiet: true });
  try {
    const host = new WebSocket(`ws://127.0.0.1:${srv.port}/`);
    await new Promise((r) => host.once("open", r));
    host.send(JSON.stringify({ type: "hello", role: "host" }));
    const act = (op: string, extra = {}) => host.send(JSON.stringify({ type: "action", op, ...extra }));
    const a = await makeClient(srv.port, "early", 5, 2);
    const b = await makeClient(srv.port, "ontime", 40, 2);
    const pinger = setInterval(() => [a, b].forEach((c) => c.sendLater({ type: "ping", t0: c.local() })), 60);
    await sleep(1500);

    act("setMode", { mode: "armed" });
    act("reset");
    await sleep(100);
    assert.equal(srv.game.phase, "armed");
    // "early" taps while the question is still being read.
    a.sendLater({ type: "buzz", t: a.sync.toServer(a.local()), synced: true });
    await sleep(60);
    assert.ok(srv.game.players.get([...srv.game.players.values()].find((p) => p.name === "early")!.id)!.lockedUntil > 0);
    assert.equal(srv.game.queue.length, 0);

    act("open");
    await sleep(250); // past openAt (150 ms lead) and the 250 ms lockout from the early tap
    b.sendLater({ type: "buzz", t: b.sync.toServer(b.local()), synced: true });
    await sleep(300);
    assert.equal(srv.game.players.get(srv.game.queue[0].playerId)!.name, "ontime");
    clearInterval(pinger);
    [a, b].forEach((c) => c.ws.close());
    host.close();
  } finally {
    await srv.close();
  }
});

test("wrong answer passes to next in queue and locks that player out", { timeout: 20000 }, async () => {
  const srv = await startServer({ port: 0, quiet: true });
  try {
    const g = srv.game;
    const host = new WebSocket(`ws://127.0.0.1:${srv.port}/`);
    await new Promise((r) => host.once("open", r));
    host.send(JSON.stringify({ type: "hello", role: "host" }));
    const act = (op: string, extra = {}) => host.send(JSON.stringify({ type: "action", op, ...extra }));
    const a = await makeClient(srv.port, "A", 1, 0);
    const b = await makeClient(srv.port, "B", 1, 0);
    await sleep(100);
    act("reset");
    await sleep(50);
    a.ws.send(JSON.stringify({ type: "buzz", t: null, synced: false }));
    await sleep(10);
    b.ws.send(JSON.stringify({ type: "buzz", t: null, synced: false }));
    await sleep(250);
    assert.equal(g.phase, "answering");
    const idA = g.queue[0].playerId;
    assert.equal(g.players.get(idA)!.name, "A");
    act("wrong", { id: idA });
    await sleep(50);
    assert.equal(g.players.get(g.queue[0].playerId)!.name, "B");
    a.ws.send(JSON.stringify({ type: "buzz", t: null, synced: false }));
    await sleep(50);
    assert.equal(g.queue.length, 1, "excluded player cannot re-buzz");
    act("correct", { id: g.queue[0].playerId });
    await sleep(50);
    assert.equal(g.players.get(g.queue[0].playerId)!.score, 10);
    [a, b].forEach((c) => c.ws.close());
    host.close();
  } finally {
    await srv.close();
  }
});
