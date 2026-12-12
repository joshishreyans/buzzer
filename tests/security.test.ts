// Tests for the defences in server/guard.ts and how the server uses them.
import { test, after, before } from "node:test";
import assert from "node:assert/strict";
import { request } from "node:http";
import WebSocket from "ws";
import { startServer } from "../server/index.ts";
import { Bucket, LIMITS, cleanLog, isSafeHost } from "../server/guard.ts";
import { lanAddresses } from "../server/net.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let srv: Awaited<ReturnType<typeof startServer>>;
let base: string;
before(async () => {
  srv = await startServer({ port: 0, quiet: true });
  base = `127.0.0.1:${srv.port}`;
});
after(() => srv.close());

/** Open a WebSocket; resolves with the socket, or with the HTTP status if refused. */
function connect(host = base, headers: Record<string, string> = {}): Promise<WebSocket | number> {
  return new Promise((resolve) => {
    const ws = new WebSocket(`ws://${host}/`, { headers });
    ws.on("open", () => resolve(ws));
    ws.on("unexpected-response", (_req, res) => resolve(res.statusCode ?? 0));
    ws.on("error", () => resolve(0));
  });
}
async function open(host = base, headers: Record<string, string> = {}): Promise<WebSocket> {
  const ws = await connect(host, headers);
  assert.ok(ws instanceof WebSocket, `expected a connection, got ${ws}`);
  return ws;
}
/** Collect messages of one type for a while. */
function collect(ws: WebSocket, type: string, ms: number): Promise<any[]> {
  const got: any[] = [];
  const on = (d: unknown) => { const m = JSON.parse(String(d)); if (m.type === type) got.push(m); };
  ws.on("message", on);
  return sleep(ms).then(() => { ws.off("message", on); return got; });
}
function get(path: string, headers: Record<string, string> = {}, method = "GET", body?: string) {
  return new Promise<{ status: number; headers: Record<string, any> }>((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port: srv.port, path, method, headers }, (res) => {
      res.resume();
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers }));
    });
    req.on("error", reject);
    req.end(body);
  });
}
async function removeAllPlayers() {
  for (const id of [...srv.game.players.keys()]) srv.game.action("kick", { id });
}

test("an oversized message does not crash the server", async () => {
  const bad = await open();
  bad.on("error", () => {});
  bad.send("x".repeat(LIMITS.msgBurst * 1000));
  await sleep(200);
  const ok = await open();
  const pongs = collect(ok, "pong", 300);
  ok.send(JSON.stringify({ type: "ping", t0: 1 }));
  assert.equal((await pongs).length, 1);
  ok.close();
});

test("malformed messages are ignored", async () => {
  const ws = await open();
  ws.send(JSON.stringify({ type: "hello", role: "player", name: { toString: null } }));
  ws.send("null");
  ws.send("[1,2]");
  await sleep(100);
  const pongs = collect(ws, "pong", 300);
  ws.send(JSON.stringify({ type: "ping", t0: 1 }));
  assert.equal((await pongs).length, 1);
  ws.close();
  await removeAllPlayers();
});

test("other websites cannot open a live connection", async () => {
  assert.equal(await connect(base, { Origin: "https://evil.example" }), 403);
  assert.equal(await connect(base, { Origin: `http://localhost:${srv.port}` }), 403, "origin must match the Host");
  const own = await open(base, { Origin: `http://${base}` });
  own.close();
});

test("requests addressed to a domain name are refused (DNS rebinding)", async () => {
  assert.equal((await get("/host", { Host: `evil.example:${srv.port}` })).status, 421);
  assert.equal(await connect(base, { Host: `evil.example:${srv.port}` }), 403);
  assert.equal((await get("/", { Host: `localhost:${srv.port}` })).status, 200);
  assert.ok(isSafeHost("192.168.1.8:8080") && isSafeHost("[::1]:8080") && isSafeHost("localhost"));
  assert.ok(!isSafeHost("buzzer.example.com:8080") && !isSafeHost(undefined) && !isSafeHost("127.0.0.1.nip.io"));
});

test("pages carry security headers", async () => {
  const { headers } = await get("/");
  assert.match(headers["content-security-policy"], /frame-ancestors 'none'/);
  assert.match(headers["content-security-policy"], /script-src 'self'/);
  assert.equal(headers["x-content-type-options"], "nosniff");
  assert.equal(headers["x-frame-options"], "DENY");
});

test(`the game stops at ${LIMITS.maxPlayers} players`, async () => {
  const socks: WebSocket[] = [];
  for (let i = 0; i < LIMITS.maxPlayers; i++) {
    const ws = await open();
    ws.send(JSON.stringify({ type: "hello", role: "player", name: "p" + i }));
    socks.push(ws);
  }
  await sleep(200);
  assert.equal(srv.game.players.size, LIMITS.maxPlayers);
  const extra = await open();
  const full = collect(extra, "full", 300);
  extra.send(JSON.stringify({ type: "hello", role: "player", name: "one too many" }));
  assert.equal((await full).length, 1);
  assert.equal(srv.game.players.size, LIMITS.maxPlayers);
  for (const s of socks) s.close();
  await removeAllPlayers();
});

test("message floods are dropped and renames are throttled", async () => {
  const flooder = await open();
  flooder.send(JSON.stringify({ type: "hello", role: "player", name: "flood" }));
  const watcher = await open();
  watcher.send(JSON.stringify({ type: "hello", role: "player", name: "watch" }));
  await sleep(150);
  const pongs = collect(flooder, "pong", 400);
  const states = collect(watcher, "state", 400);
  for (let i = 0; i < 500; i++) flooder.send(JSON.stringify({ type: "ping", t0: i }));
  for (let i = 0; i < 100; i++) flooder.send(JSON.stringify({ type: "profile", name: "n" + i }));
  const p = (await pongs).length, s = (await states).length;
  assert.ok(p <= LIMITS.msgBurst + 20, `answered ${p} of 500 pings`);
  assert.ok(s <= LIMITS.renameBurst + 3, `watcher got ${s} state updates from 100 renames`);
  flooder.close();
  watcher.close();
  await removeAllPlayers();
});

test("phone error reports are rate limited and cleaned", async () => {
  const statuses = [];
  for (let i = 0; i < LIMITS.diagBurst + 3; i++) statuses.push((await get("/diag", {}, "POST", "x")).status);
  assert.deepEqual(statuses.slice(0, LIMITS.diagBurst), Array(LIMITS.diagBurst).fill(204));
  assert.equal(statuses.at(-1), 429);
  assert.equal(cleanLog("ok\n  Players join at: http://evil\u001b[2J‮"), "ok   Players join at: http://evil [2J ");
  assert.equal(cleanLog("a".repeat(1000)).length, 300);
});

test("token bucket refills over time", () => {
  let t = 0;
  const b = new Bucket(2, 10, () => t);
  assert.ok(b.take() && b.take());
  assert.ok(!b.take());
  t += 100;
  assert.ok(b.take());
  assert.ok(!b.take());
});

// These need a non-loopback address, because the laptop itself is never limited or banned.
const lan = lanAddresses()[0];
test("a device is limited in live connections; a removed phone may rejoin, a blocked one stays out", { skip: !lan && "no LAN address" }, async () => {
  const host = `${lan}:${srv.port}`;
  const socks: WebSocket[] = [];
  for (let i = 0; i < LIMITS.connectionsPerIp; i++) socks.push(await open(host));
  assert.equal(await connect(host), 429);
  for (const s of socks) s.close();
  await sleep(200);

  const phone = await open(host);
  phone.send(JSON.stringify({ type: "hello", role: "player", name: "kick me" }));
  await sleep(150);
  const find = () => [...srv.game.players.values()].filter((x) => x.name === "kick me");
  srv.game.action("kick", { id: find()[0].id });
  await sleep(100);
  const back = await open(host);
  back.send(JSON.stringify({ type: "hello", role: "player", name: "kick me" }));
  await sleep(150);
  assert.equal(find().length, 1, "removed phone joined again");

  srv.game.action("kick", { id: find()[0].id, block: true });
  await sleep(100);
  const again = await open(host);
  const kicked = collect(again, "kicked", 300);
  again.send(JSON.stringify({ type: "hello", role: "player", name: "kick me" }));
  const msgs = await kicked;
  assert.equal(msgs.length, 1);
  assert.equal((msgs[0] as any).blocked, true);
  assert.equal(find().length, 0, "blocked phone stays out");
  srv.game.action("unblock", { ip: lan });
  back.close(); again.close();
});
