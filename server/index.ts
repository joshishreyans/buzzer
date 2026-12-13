// LAN Buzzer server: serves the player/host pages and runs the game over WebSocket.
import { createServer as createHttp } from "node:http";
import { readFile } from "node:fs/promises";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { extname, join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { performance } from "node:perf_hooks";
import { isSea, getAsset } from "node:sea";
import { WebSocketServer, type WebSocket } from "ws";
import QRCode from "qrcode";
import { Game, type Player } from "./game.ts";
import { lanAddresses, isLoopback } from "./net.ts";
import { Bucket, LIMITS, cleanLog, isAllowedOrigin, isSafeHost, securityHeaders } from "./guard.ts";
import { SOUNDS } from "../client/sounds.js";

// Every file the server will ever serve. In the .exe these are embedded assets with the same keys.
export const ASSETS = [
  "client/player.html", "client/player.js", "client/watchdog.js", "client/sounds.js", "client/looks.js", "client/host.html", "client/host.js", "shared/clock-sync.js",
  "client/manifest.webmanifest",
  "client/brand/mark.svg", "client/brand/icon.svg", "client/brand/icon-180.png", "client/brand/icon-512.png", "client/brand/favicon.ico",
  ...SOUNDS.map((s) => "client/sounds/" + s.file),
];
const ROUTES: Record<string, string> = Object.fromEntries(ASSETS.map((a) => ["/" + a, a]));
ROUTES["/"] = ROUTES["/play"] = "client/player.html";
ROUTES["/host"] = "client/host.html";
ROUTES["/favicon.ico"] = "client/brand/favicon.ico";
ROUTES["/apple-touch-icon.png"] = "client/brand/icon-180.png";
const ROOT = isSea() ? "" : join(dirname(fileURLToPath(import.meta.url)), "..");

async function readStatic(key: string): Promise<Buffer> {
  if (isSea()) return Buffer.from(getAsset(key) as ArrayBuffer);
  return readFile(join(ROOT, key));
}
const QUESTIONS_MAX_BYTES = 256 * 1024;
const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".mp3": "audio/mpeg",
  ".webmanifest": "application/manifest+json",
};

export interface StartOptions {
  port?: number;
  host?: string;
  /** Allow host-control connections from non-loopback addresses (tests only). */
  allowRemoteHost?: boolean;
  quiet?: boolean;
  /** Save the game here after every change, and resume from it on start. */
  dataFile?: string;
}

export async function startServer(opts: StartOptions = {}) {
  const now = () => performance.now();
  const log = (line: string) => {
    if (!opts.quiet) console.log(line);
  };
  const game = new Game(now);
  // Hand out the sound clips that are actually here before the ones that would only beep.
  const present = await Promise.all(SOUNDS.map((x) => readStatic("client/sounds/" + x.file).then(() => true, () => false)));
  game.missingSounds = SOUNDS.flatMap((_, i) => (present[i] ? [] : [i]));
  game.soundOrder = [...SOUNDS.keys()].sort((a, b) => Number(present[b]) - Number(present[a]) || a - b);
  game.qr = (text) => QRCode.toString(text, { type: "svg", margin: 1 });
  const saver = opts.dataFile ? makeSaver(game, opts.dataFile, log) : null;

  const http = createHttp(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    const path = url.pathname;
    const ip = req.socket.remoteAddress ?? "?";
    // Only answer to "localhost" or an IP address, never a domain name (DNS-rebinding defence).
    if (!isSafeHost(req.headers.host)) {
      res.writeHead(421, { "content-type": "text/plain" }).end("Open the buzzer by its IP address.");
      return;
    }
    if (path === "/host/questions" && req.method === "POST") {
      // The host uploads a question list (too big for a live message). Laptop only.
      const local = opts.allowRemoteHost || isLoopback(req.socket.remoteAddress);
      if (!local || !isAllowedOrigin(req)) return void res.writeHead(403).end();
      const chunks: Buffer[] = [];
      let size = 0;
      req.on("data", (c: Buffer) => {
        size += c.length;
        if (size > QUESTIONS_MAX_BYTES) {
          res.writeHead(413, { "content-type": "application/json" }).end(JSON.stringify({ error: "That file is too big (limit 256 KB)." }));
          req.destroy();
          return;
        }
        chunks.push(c);
      });
      req.on("end", () => {
        if (res.headersSent) return;
        const count = game.setQuestions(Buffer.concat(chunks).toString("utf8"));
        log(`  Loaded ${count} questions`);
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ count }));
      });
      req.on("error", () => {});
      return;
    }
    if (path === "/diag" && req.method === "POST") {
      // Phones report connection problems here over plain HTTP (works even when WebSocket is blocked).
      if (!isAllowedOrigin(req)) return void res.writeHead(403).end();
      let bucket = diagBuckets.get(ip);
      if (!bucket) diagBuckets.set(ip, (bucket = new Bucket(LIMITS.diagBurst, LIMITS.diagPerSec, now)));
      if (!bucket.take()) return void res.writeHead(429).end();
      let body = "";
      req.on("data", (c) => {
        body += c;
        if (body.length > 4000) req.destroy();
      });
      req.on("end", () => {
        log(`  [phone ${ip}] ${cleanLog(body)}`);
        res.writeHead(204).end();
      });
      req.on("error", () => {});
      return;
    }
    if (!isLoopback(ip) && !path.startsWith("/client/brand/") && path !== "/favicon.ico") log(`  [${ip}] opened ${path}`);
    if (path === "/host" && !opts.allowRemoteHost && !isLoopback(req.socket.remoteAddress)) {
      res.writeHead(403, { "content-type": "text/plain", ...securityHeaders(req.headers.host!) }).end("The host screen only opens on the laptop running the buzzer.");
      return;
    }
    const key = ROUTES[path];
    if (!key) {
      res.writeHead(404).end("Not found");
      return;
    }
    try {
      const body = await readStatic(key);
      res.writeHead(200, {
        "content-type": TYPES[extname(key)] ?? "application/octet-stream",
        "cache-control": "no-cache",
        ...securityHeaders(req.headers.host!),
      });
      res.end(body);
    } catch {
      res.writeHead(404).end("Not found");
    }
  });

  const diagBuckets = new Map<string, Bucket>();
  const connsPerIp = new Map<string, number>();
  const wss = new WebSocketServer({ noServer: true, maxPayload: 4096 });
  wss.on("error", () => {});
  http.on("upgrade", (req, socket, head) => {
    socket.on("error", () => {});
    const ip = req.socket.remoteAddress ?? "?";
    const remote = !isLoopback(ip);
    const reject = (status: string) => {
      socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    };
    if (!isSafeHost(req.headers.host) || !isAllowedOrigin(req)) {
      log(`  [${ip}] refused a live connection from another website`);
      return reject("403 Forbidden");
    }
    if (remote && (connsPerIp.get(ip) ?? 0) >= LIMITS.connectionsPerIp) return reject("429 Too Many Requests");
    if (remote) log(`  [${ip}] live connection requested`);
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
  });

  wss.on("connection", (ws: WebSocket, req) => {
    ws.binaryType = "nodebuffer";
    // `ws` already disables Nagle; make sure anyway so tiny buzz frames go out immediately.
    (req.socket as any).setNoDelay?.(true);
    const send = (m: unknown) => {
      if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(m));
    };
    let player: Player | null = null;
    let isHost = false;
    let serverPing: ReturnType<typeof setInterval> | null = null;
    const ip = req.socket.remoteAddress ?? "?";
    const remote = !isLoopback(ip);
    if (remote) log(`  [${ip}] live connection open`);
    connsPerIp.set(ip, (connsPerIp.get(ip) ?? 0) + 1);
    // Oversized or malformed frames surface here; without a listener they would crash the server.
    ws.on("error", () => {});
    const msgBucket = new Bucket(LIMITS.msgBurst, LIMITS.msgPerSec, now);
    const renameBucket = new Bucket(LIMITS.renameBurst, LIMITS.renamePerSec, now);
    let dropped = 0;

    ws.on("message", (raw) => {
      if (!msgBucket.take()) {
        if (++dropped > LIMITS.maxDropped) ws.close(1008, "Too many messages");
        return;
      }
      try {
        onMessage(raw);
      } catch (e: any) {
        log(`  [${ip}] ignored a bad message: ${cleanLog(String(e?.message ?? e), 120)}`);
      }
    });

    const onMessage = (raw: unknown) => {
      let m: any;
      try {
        m = JSON.parse(String(raw));
      } catch {
        return;
      }
      if (!m || typeof m !== "object") return;

      // Clock sync works for everyone, answered as fast as possible.
      if (m.type === "ping") {
        send({ type: "pong", t0: m.t0, ts: now() });
        return;
      }

      if (m.type === "hello") {
        if (m.role === "host") {
          if (!opts.allowRemoteHost && !isLoopback(req.socket.remoteAddress)) {
            send({ type: "error", message: "Host controls are only available on the laptop." });
            return;
          }
          isHost = true;
          game.addHost(send);
        } else if (!player) {
          if (remote && game.isBanned(ip)) {
            send({ type: "kicked", blocked: true });
            ws.close(1008, "Blocked by host");
            return;
          }
          player = game.join(typeof m.token === "string" ? m.token : undefined, m.name, m.team, send, ip, { color: m.color, emoji: m.emoji });
          if (!player) {
            send({ type: "full", max: LIMITS.maxPlayers });
            ws.close(1008, "Game is full");
            return;
          }
          log(`  ${cleanLog(player.name, 40)} joined from ${ip}`);
          // Server-originated pings give a trusted RTT for clamping client timestamps.
          serverPing = setInterval(() => send({ type: "sp", ts: now() }), 1000);
          send({ type: "sp", ts: now() });
        }
        return;
      }

      if (player) {
        switch (m.type) {
          case "spr":
            if (typeof m.ts === "number") game.recordRtt(player, now() - m.ts);
            break;
          case "stats":
            player.clientStats = {
              rtt: num(m.rtt),
              jitter: num(m.jitter),
              err: num(m.err),
              synced: !!m.synced,
            };
            break;
          case "buzz":
            game.buzz(player, typeof m.t === "number" ? m.t : null, !!m.synced);
            break;
          case "profile":
            // Every rename is broadcast to everyone, so keep them slow.
            if (renameBucket.take()) game.updateProfile(player, { name: m.name, team: m.team, color: m.color, emoji: m.emoji });
            break;
        }
      } else if (isHost && m.type === "action" && typeof m.op === "string") {
        game.action(m.op, m);
      }
    };

    ws.on("close", (code) => {
      const left = (connsPerIp.get(ip) ?? 1) - 1;
      if (left > 0) connsPerIp.set(ip, left);
      else connsPerIp.delete(ip);
      if (remote) log(`  [${ip}] live connection closed (${code})${player ? " - " + cleanLog(player.name, 40) : ""}`);
      if (serverPing) clearInterval(serverPing);
      if (player) game.leave(player);
      if (isHost) game.removeHost(send);
    });
  });

  // Push connection stats to the host screen once a second.
  const statsTimer = setInterval(() => {
    const hv = game.hostView();
    for (const h of game.hosts) h(hv);
  }, 1000);

  try {
    await new Promise<void>((resolve, reject) => {
      http.once("error", reject);
      http.listen(opts.port ?? 8080, opts.host ?? "0.0.0.0", () => {
        http.off("error", reject);
        resolve();
      });
    });
  } catch (e) {
    // Port busy etc.: tidy up so the caller can try another port.
    clearInterval(statsTimer);
    game.dispose();
    throw e;
  }
  const port = (http.address() as any).port as number;

  const ips = lanAddresses();
  const urls = ips.map((ip) => `http://${ip}:${port}/`);
  const qrSvg = urls[0] ? await QRCode.toString(urls[0], { type: "svg", margin: 1 }) : null;
  game.meta = { joinUrls: urls, qrSvg };

  if (!opts.quiet) {
    console.log("\n  LAN Buzzer is running\n");
    console.log(`  Host screen (open on this laptop):  http://localhost:${port}/host`);
    if (urls.length) {
      console.log(`  Players join at:                    ${urls[0]}`);
      for (const u of urls.slice(1)) console.log(`                                      ${u}`);
    } else {
      console.log("  No network found. Connect this laptop to Wi-Fi or turn on its hotspot.");
    }
    console.log("\n  If Windows asks about the firewall, allow access on Private networks.\n");
  }

  return {
    port,
    game,
    /** Write the game file now (call before the process exits). */
    flush: () => saver?.flush(),
    close: () =>
      new Promise<void>((resolve) => {
        clearInterval(statsTimer);
        game.dispose();
        saver?.flush();
        for (const c of wss.clients) c.terminate();
        wss.close();
        http.close(() => resolve());
      }),
  };
}

function num(x: unknown): number | null {
  return typeof x === "number" && Number.isFinite(x) ? x : null;
}


/** Loads the saved game, then saves (debounced, atomically) after every change. */
function makeSaver(game: Game, file: string, log: (line: string) => void) {
  try {
    game.restore(JSON.parse(readFileSync(file, "utf8")));
    if (game.players.size) log(`  Resumed the saved game: ${game.players.size} players.`);
  } catch (e: any) {
    if (e?.code !== "ENOENT") log(`  Couldn't read the saved game (${e?.message ?? e}); starting fresh.`);
  }
  let timer: ReturnType<typeof setTimeout> | null = null;
  let warned = false;
  const flush = () => {
    if (timer) clearTimeout(timer);
    timer = null;
    try {
      mkdirSync(dirname(file), { recursive: true });
      const tmp = file + ".tmp";
      writeFileSync(tmp, JSON.stringify(game.toJSON(), null, 1));
      renameSync(tmp, file);
    } catch (e: any) {
      if (!warned) log(`  Couldn't save the game: ${e?.message ?? e}`);
      warned = true;
    }
  };
  game.onChange = () => {
    timer ??= setTimeout(flush, 400);
  };
  return { flush };
}
