// Stage a demo game with made-up players and capture 1080×1920 screenshots (Instagram story size)
// with headless Microsoft Edge, driven over the Chrome DevTools Protocol.
// Usage: npm run screenshots   (writes docs/screenshots/; Windows + Edge)
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const { tmpdir } = await import("node:os");
const { mkdtempSync } = await import("node:fs");
const repo = join(import.meta.dirname, "..");
const out = process.argv[2] ?? join(repo, "docs", "screenshots");
const scratch = mkdtempSync(join(tmpdir(), "buzzer-shots-"));
const { default: WS } = await import(pathToFileURL(join(repo, "node_modules/ws/wrapper.mjs")).href);
const PORT = 8086, BASE = `http://localhost:${PORT}`;
const EDGE = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
mkdirSync(join(out, "screens"), { recursive: true });
mkdirSync(join(out, "story"), { recursive: true });

// ---------- server ----------
const data = join(scratch, "demo-game.json");
rmSync(data, { force: true });
const server = spawn(process.execPath, ["server/main.ts"], {
  cwd: repo, env: { ...process.env, PORT: String(PORT), BUZZER_NO_BROWSER: "1", BUZZER_DATA: data }, stdio: "ignore",
});
await sleep(2500);

// ---------- headless Edge ----------
const profile = join(scratch, "edge-profile");
const edge = spawn(EDGE, ["--headless=new", "--remote-debugging-port=9333", `--user-data-dir=${profile}`, "--no-first-run",
  "--no-default-browser-check", "--hide-scrollbars", "--mute-audio", "--force-color-profile=srgb", "about:blank"], { stdio: "ignore" });
let ver;
for (let i = 0; i < 40 && !ver; i++) {
  await sleep(250);
  ver = await fetch("http://127.0.0.1:9333/json/version").then((r) => r.json()).catch(() => null);
}
const b = await cdp(ver.webSocketDebuggerUrl);

async function cdp(url) {
  const ws = new WebSocket(url);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  let id = 0;
  const pending = new Map();
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.id && pending.has(m.id)) {
      const { res, rej } = pending.get(m.id);
      pending.delete(m.id);
      m.error ? rej(new Error(m.error.message)) : res(m.result);
    }
  };
  return {
    send: (method, params = {}, sessionId) => new Promise((res, rej) => {
      const i = ++id;
      pending.set(i, { res, rej });
      ws.send(JSON.stringify({ id: i, method, params, ...(sessionId ? { sessionId } : {}) }));
    }),
    close: () => ws.close(),
  };
}

async function newPage(width, height, scale, mobile) {
  const { browserContextId } = await b.send("Target.createBrowserContext"); // own storage per page
  const { targetId } = await b.send("Target.createTarget", { url: "about:blank", browserContextId });
  const { sessionId } = await b.send("Target.attachToTarget", { targetId, flatten: true });
  const s = (m, p) => b.send(m, p, sessionId);
  await s("Page.enable");
  await s("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: scale, mobile });
  if (mobile) await s("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
  return {
    goto: async (url, wait = 1800) => { await s("Page.navigate", { url }); await sleep(wait); },
    eval: async (expr) => (await s("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true })).result?.value,
    shot: async (file) => {
      const { data } = await s("Page.captureScreenshot", { format: "png" });
      writeFileSync(file, Buffer.from(data, "base64"));
      console.log("saved", file);
    },
    tap: async (x, y) => {
      await s("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
      await s("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    },
  };
}

// ---------- demo players ----------
function bot(name, team, color, emoji) {
  const ws = new WS(`ws://127.0.0.1:${PORT}/`);
  ws.on("open", () => ws.send(JSON.stringify({ type: "hello", role: "player", name, team, color, emoji })));
  ws.on("message", (d) => {
    const m = JSON.parse(d);
    if (m.type === "sp") ws.send(JSON.stringify({ type: "spr", ts: m.ts }));
  });
  return { buzz: () => ws.send(JSON.stringify({ type: "buzz", t: null, synced: false })), close: () => ws.close() };
}
let S = null;
const host = new WS(`ws://127.0.0.1:${PORT}/`);
host.on("open", () => host.send(JSON.stringify({ type: "hello", role: "host" })));
host.on("message", (d) => { const m = JSON.parse(d); if (m.type === "hostState") S = m; });
const act = (op, extra = {}) => host.send(JSON.stringify({ type: "action", op, ...extra }));
const idOf = (name) => S.players.find((p) => p.name === name).id;

// ---------- 1. phone join screen ----------
const phone = await newPage(360, 640, 3, true);
await phone.goto(`${BASE}/`);
await phone.eval(`(() => {
  const set = (id, v) => { const e = document.getElementById(id); e.value = v; e.dispatchEvent(new Event("input")); };
  set("name", "Priya"); set("team", "Quizzly Bears");
  document.querySelector('#colors [data-i="1"]').click();
  document.querySelector('#emojis [data-i="5"]').click();
  document.activeElement?.blur();
  const j = document.getElementById("join"); j.scrollTop = document.getElementById("name").closest("label").offsetTop - 28;
})()`);
await sleep(300);
await phone.shot(join(out, "screens", "phone-1-join.png"));
await phone.eval(`document.getElementById("go").click()`);
await sleep(1200);

const bots = {
  Arjun: bot("Arjun", "Quizzly Bears", 0, 0),
  Meera: bot("Meera", "Brainiacs", 7, 8),
  Kabir: bot("Kabir", "Brainiacs", 0, 0),
  Zoe: bot("Zoe", "Know-It-Owls", 4, 0),
  Sam: bot("Sam", "Know-It-Owls", 0, 0),
};
await sleep(1200);

act("settings", { points: 10, wrongPenalty: 0, answerSec: 12, teamBuzz: false });
await fetch(`${BASE}/host/questions`, {
  method: "POST",
  body: [
    "Which planet has the most moons? | Saturn",
    "What is the capital of Australia? | Canberra",
    "How many bones are in the adult human body? | 206",
    "Which element has the symbol Au? | Gold",
    "Who painted the Mona Lisa? | Leonardo da Vinci",
    "What is the largest ocean on Earth? | Pacific",
    "In which year did humans first walk on the Moon? | 1969",
    "What is the fastest land animal? | Cheetah",
    "Which country gave the world chess? | India",
    "How many players are on a cricket team? | 11",
  ].join("\n"),
});
await sleep(400);

const PHONE_TAP = [180, 330];
async function round(order, results) {
  act("reset");
  await sleep(900);
  for (const [who, gap] of order) {
    await sleep(gap);
    if (who === "phone") await phone.tap(...PHONE_TAP);
    else bots[who].buzz();
  }
  await sleep(500);
  for (const [who, ok] of results) {
    act(ok ? "correct" : "wrong", { id: idOf(who) });
    await sleep(350);
  }
}

// Warm-up rounds so scores and awards have something to show.
await round([["Meera", 0], ["Zoe", 140], ["Arjun", 90], ["Kabir", 120], ["Sam", 110]], [["Meera", true]]);
await round([["Zoe", 0], ["Arjun", 160], ["Sam", 120], ["Meera", 100], ["Kabir", 90]], [["Zoe", false], ["Arjun", true]]);
await round([["phone", 0], ["Meera", 130], ["Zoe", 80], ["Arjun", 140], ["Kabir", 70], ["Sam", 100]], [["Priya", true]]);
await round([["Zoe", 0], ["Kabir", 110], ["Arjun", 150], ["Meera", 90], ["Sam", 120]], [["Zoe", false], ["Kabir", true]]);
await round([["Arjun", 0], ["phone", 120], ["Zoe", 90], ["Meera", 140], ["Sam", 80], ["Kabir", 100]], [["Arjun", true]]);
await round([["Sam", 0], ["Zoe", 130], ["Meera", 120], ["Kabir", 100], ["Arjun", 90]], [["Sam", true]]);

// ---------- 2. the feature round: question 7 ----------
const proj = await newPage(1920, 1080, 2, false);
await proj.goto(`${BASE}/host`, 2500);
act("reset");
await sleep(1600);
await phone.shot(join(out, "screens", "phone-2-buzz.png"));
await proj.eval(`document.body.classList.add("projector")`);
await sleep(1200);
await proj.shot(join(out, "screens", "projector-1-question.png"));

await phone.tap(...PHONE_TAP);
for (const [who, gap] of [["Meera", 118], ["Zoe", 64], ["Arjun", 151], ["Kabir", 83]]) { await sleep(gap); bots[who].buzz(); }
await sleep(2600); // settle + winner flash fades
await phone.shot(join(out, "screens", "phone-3-first.png"));
await proj.shot(join(out, "screens", "projector-2-winner.png"));
await proj.eval(`document.body.classList.remove("projector")`);
await sleep(800);
await proj.shot(join(out, "screens", "host-laptop.png"));

act("reveal");
await proj.eval(`document.body.classList.add("projector")`);
await sleep(1400);
await proj.shot(join(out, "screens", "projector-3-answer.png"));
act("correct", { id: idOf("Priya") });
await sleep(600);

// ---------- 3. podium ----------
await proj.eval(`document.body.classList.remove("projector")`);
act("podium", { on: true });
await sleep(7400);
await proj.shot(join(out, "screens", "projector-4-podium.png"));
await sleep(500);
await phone.shot(join(out, "screens", "phone-4-podium.png"));

// ---------- 4. 9:16 story frames around the landscape shots ----------
const frame = await newPage(360, 640, 3, false);
const { readFileSync } = await import("node:fs");
const LOGO = "data:image/svg+xml;base64," + readFileSync(join(repo, "client/brand/mark.svg")).toString("base64");
const img = (f) => pathToFileURL(join(out, "screens", f)).href;
const story = (shot, kicker, title, sub, phoneShot = "", crop = 0) => `<!doctype html><meta charset="utf-8"><style>
  html,body{margin:0;width:360px;height:640px;background:#0B0B0C;color:#EDEDEF;font-family:"Segoe UI Variable Display","Segoe UI",sans-serif;-webkit-font-smoothing:antialiased;overflow:hidden}
  .wrap{position:absolute;inset:0;display:flex;flex-direction:column;padding:40px 24px 34px}
  .brand{display:flex;align-items:center;gap:9px;font-weight:700;font-size:17px;letter-spacing:-.02em}
  .brand img{width:26px;height:26px}
  .mid{margin:auto 0;padding-bottom:10px}
  .kicker{margin-top:26px;font-size:11px;font-weight:600;letter-spacing:.14em;text-transform:uppercase;color:#FF3B30}
  h1{margin:10px 0 0;font-size:38px;line-height:1.02;letter-spacing:-.045em;font-weight:700}
  p{margin:12px 0 0;font-size:15px;line-height:1.4;color:#8B8B91}
  .shot{margin:26px -24px 0;position:relative}
  .shot img.main{display:block;width:100%;border-top:1px solid #232327;border-bottom:1px solid #232327}
  .foot{padding-top:22px;display:flex;justify-content:space-between;font-size:11px;color:#5C5C62;font-family:ui-monospace,Consolas,monospace}
  .phone{position:absolute;right:22px;bottom:-136px;width:98px;border-radius:16px;border:3px solid #2A2A2E;box-shadow:0 18px 50px rgba(0,0,0,.7);overflow:hidden;background:#000}
  .phone img{display:block;width:100%}
</style><div class="wrap">
  <div class="brand"><img src="${LOGO}">Buzzer</div>
  <div class="mid"><div class="kicker">${kicker}</div><h1>${title}</h1><p>${sub}</p>
  <div class="shot">${crop ? `<div style="overflow:hidden;aspect-ratio:${crop * 1920}/1080;border-top:1px solid #232327;border-bottom:1px solid #232327"><img style="display:block;width:${100 / crop}%" src="${img(shot)}"></div>` : `<img class="main" src="${img(shot)}">`}
  ${phoneShot ? `<div class="phone"><img src="${img(phoneShot)}"></div>` : ""}</div>${phoneShot ? `<div style="height:136px"></div>` : ""}</div>
  ${phoneShot ? "" : `<div class="foot"><span>Phones join by QR</span><span>No app · No internet</span></div>`}
</div>`;
const frames = [
  ["story-1-buzz.png", "projector-2-winner.png", "Quiz night", "Who buzzed<br>first?", "Judged by the moment of the tap, to the millisecond. Not by whose Wi-Fi is faster.",
    "phone-3-first.png"],
  ["story-2-question.png", "projector-1-question.png", "On the big screen", "Questions up,<br>buzzers open.", "Load your question list, press Next, and the projector does the rest.", "phone-2-buzz.png"],
  ["story-3-answer.png", "projector-3-answer.png", "The reveal", "1969.", "The host sees the answer blurred. One key shows it to the room."],
  ["story-4-podium.png", "projector-4-podium.png", "Final results", "Podium, confetti<br>and awards.", "Fastest finger, Sharpshooter, Trigger happy, all from the night's buzzes.", "phone-4-podium.png"],
  ["story-5-host.png", "host-laptop.png", "Behind the scenes", "Run it all from<br>one laptop.", "Scores, queue, timer, undo and team sounds. Double-click buzzer.exe and go.", "", 0.47],
];
for (const [file, shot, k, t, s, ph, crop] of frames) {
  const html = join(scratch, "frame.html");
  writeFileSync(html, story(shot, k, t, s, ph, crop));
  await frame.goto(pathToFileURL(html).href, 900);
  await frame.shot(join(out, "story", file));
}

for (const x of Object.values(bots)) x.close();
host.close();
b.close();
edge.kill();
server.kill();
await sleep(500);
rmSync(scratch, { recursive: true, force: true });
process.exit(0);
