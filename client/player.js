import { ClockSync } from "/shared/clock-sync.js";

const $ = (id) => document.getElementById(id);
const pad = $("pad"), big = $("big"), small = $("small");
const sync = new ClockSync();

let ws = null;
let state = null; // last server state
let myId = null;
let localLockUntil = 0; // local-clock ms; false-start lockout shown immediately
let buzzedRound = -1; // round number we last buzzed in
let unlockTimer = null;
let retry = 400;

// ---------- join ----------
$("name").value = localStorage.getItem("buzz.name") || "";
$("team").value = localStorage.getItem("buzz.team") || "";
$("go").addEventListener("click", start);
$("name").addEventListener("keydown", (e) => e.key === "Enter" && start());
$("team").addEventListener("keydown", (e) => e.key === "Enter" && start());

function start() {
  const name = $("name").value.trim();
  if (!name) return $("name").focus();
  localStorage.setItem("buzz.name", name);
  localStorage.setItem("buzz.team", $("team").value.trim());
  $("join").hidden = true;
  $("game").hidden = false;
  keepAwake();
  connect();
}

// ---------- connection + clock sync ----------
let attempts = 0;
let openTimer = null;

// Report connection trouble over plain HTTP, which works even when WebSocket is blocked.
function diag(what) {
  const info = JSON.stringify({ what, attempts, ua: navigator.userAgent, href: location.href });
  try { fetch("/diag", { method: "POST", body: info, keepalive: true }).catch(() => {}); } catch {}
}

function showBlocked(detail) {
  pad.className = "out";
  big.textContent = "Offline";
  small.innerHTML = "Can't open a live connection to the laptop.<br><small style='font-size:15px;opacity:.8'>" +
    "Turn off any VPN, ad-blocker, data saver or security app on this phone, or try a different browser (Chrome / Safari). " +
    "Then reload.<br>(" + detail + ")</small>";
}

function connect() {
  attempts++;
  try {
    ws = new WebSocket(`ws://${location.host}/`);
  } catch (e) {
    $("conn").textContent = "blocked";
    showBlocked(String(e && e.message || e));
    diag("constructor threw: " + (e && e.message || e));
    return;
  }
  clearTimeout(openTimer);
  const thisWs = ws;
  openTimer = setTimeout(() => {
    if (thisWs.readyState === 0) {
      diag("websocket still not open after 5s (attempt " + attempts + ")");
      showBlocked("live connection timed out");
      thisWs.close();
    }
  }, 5000);
  ws.onerror = () => {
    if (attempts <= 3) diag("websocket error before open=" + (thisWs.readyState));
  };
  ws.onopen = () => {
    clearTimeout(openTimer);
    if (attempts > 1) diag("websocket opened after " + attempts + " attempts");
    retry = 400;
    $("conn").textContent = "live";
    $("conn").className = "";
    ws.send(JSON.stringify({
      type: "hello", role: "player",
      token: localStorage.getItem("buzz.token") || undefined,
      name: localStorage.getItem("buzz.name"), team: localStorage.getItem("buzz.team") || "",
    }));
    // Burst of pings for a fast first sync.
    for (let i = 0; i < 8; i++) setTimeout(ping, i * 40);
  };
  ws.onmessage = (ev) => onMessage(JSON.parse(ev.data));
  ws.onclose = () => {
    clearTimeout(openTimer);
    $("conn").textContent = "reconnecting…";
    $("conn").className = "bad";
    if (state) render();
    setTimeout(connect, retry);
    retry = Math.min(retry * 1.5, 3000);
  };
}

function send(m) {
  if (ws && ws.readyState === 1) ws.send(JSON.stringify(m));
}

function ping() {
  send({ type: "ping", t0: performance.now() });
}
// Frequent pings keep phone Wi-Fi out of power-save and keep the clock estimate fresh.
setInterval(ping, 250);
setInterval(() => {
  send({ type: "stats", rtt: round(sync.minRtt), jitter: round(sync.jitter), err: round(sync.precision), synced: sync.synced });
  const e = sync.precision;
  $("sync").textContent = sync.minRtt == null ? "" :
    `ping ${round(sync.minRtt)} ms · ${sync.synced ? `sync ±${round(e)} ms` : "syncing…"}`;
}, 1000);

function onMessage(m) {
  switch (m.type) {
    case "pong":
      sync.addSample(m.t0, m.ts, performance.now());
      break;
    case "sp":
      send({ type: "spr", ts: m.ts });
      break;
    case "welcome":
      myId = m.id;
      localStorage.setItem("buzz.token", m.token);
      break;
    case "state": {
      const prev = state;
      state = m;
      if (m.rank != null) buzzedRound = m.round;
      if (m.rank != null && (!prev || prev.rank == null || prev.decided !== m.decided) && m.decided && m.rank === 1) vibrate([60, 40, 60]);
      $("me").textContent = m.name;
      $("myteam").textContent = m.team || "";
      $("score").textContent = m.score;
      scheduleUnlock();
      render();
      break;
    }
    case "falseStart": {
      const loc = sync.toLocal(m.until);
      if (loc != null) localLockUntil = Math.max(localLockUntil, loc);
      render();
      setTimeout(render, Math.max(0, localLockUntil - performance.now()) + 5);
      break;
    }
    case "kicked":
      // Token is kept: if the host undoes the removal, a reload rejoins as the same player.
      ws.onclose = null;
      ws.close();
      $("conn").textContent = "disconnected";
      $("conn").className = "bad";
      big.textContent = "Out";
      small.textContent = "The host removed you from this game.";
      pad.className = "out";
      break;
    case "newGame":
      // Host started a fresh game: forget this game's identity and show the join screen again.
      localStorage.removeItem("buzz.token");
      location.reload();
      break;
    case "full":
      ws.onclose = null;
      ws.close();
      $("conn").textContent = "disconnected";
      $("conn").className = "bad";
      big.textContent = "Full";
      small.textContent = `This game already has ${m.max} players. Ask the host to remove someone, then reload.`;
      pad.className = "out";
      break;
  }
}

// ---------- buzzing ----------
function serverNow() {
  return sync.toServer(performance.now());
}

/** Is the buzzer live right now (from this phone's point of view)? */
function isLive() {
  if (!state || state.excluded || state.rank != null || buzzedRound === state.round) return false;
  if (state.phase !== "open" && state.phase !== "answering") return false;
  if (state.mode === "armed") {
    const sn = serverNow();
    if (sn != null && sn < state.openAt) return false;
  }
  return performance.now() >= localLockUntil;
}

function onPress(ev) {
  ev.preventDefault();
  // event.timeStamp is when the OS delivered the touch, before our JS ran.
  let tLocal = ev.timeStamp;
  if (!(tLocal > 0) || Math.abs(tLocal - performance.now()) > 10000) tLocal = performance.now();
  if (!state || state.excluded || buzzedRound === state.round || state.rank != null) return;
  if (state.phase === "locked") return;
  if (performance.now() < localLockUntil) return;

  const armedEarly = state.mode === "armed" && !isLive();
  tapWave(ev);
  pad.classList.add("pressed");
  setTimeout(() => pad.classList.remove("pressed"), 120);
  vibrate(30);

  send({ type: "buzz", t: sync.toServer(tLocal), synced: sync.synced });
  if (armedEarly) {
    // Show the penalty instantly; the server confirms with `falseStart`.
    localLockUntil = tLocal + 250;
    render();
    setTimeout(render, 260);
  } else {
    buzzedRound = state.round;
    big.textContent = "Sent";
    small.textContent = "Checking who was first…";
    pad.className = "queued";
  }
}

pad.addEventListener("pointerdown", onPress);
document.addEventListener("keydown", (e) => {
  if ((e.code === "Space" || e.code === "Enter") && !$("game").hidden && !e.repeat) onPress(e);
});
pad.addEventListener("contextmenu", (e) => e.preventDefault());

// In armed mode, light up exactly at openAt on the shared clock.
function scheduleUnlock() {
  clearTimeout(unlockTimer);
  if (!state || state.mode !== "armed" || state.phase !== "open") return;
  const loc = sync.toLocal(state.openAt);
  if (loc == null) return;
  const wait = loc - performance.now();
  if (wait > 0) unlockTimer = setTimeout(render, wait);
}

// ---------- render ----------
function render() {
  if (!state) return;
  const ord = (n) => n + (["th", "st", "nd", "rd"][(n % 100 - 20) % 10] || ["th", "st", "nd", "rd"][n % 100] || "th");
  let cls, b, s;
  if (!ws || ws.readyState !== 1) {
    cls = "locked"; b = "…"; s = "Reconnecting to the laptop";
  } else if (performance.now() < localLockUntil) {
    cls = "false"; b = "Early"; s = "Too early. Locked for a moment.";
  } else if (state.excluded) {
    cls = "out"; b = "Out"; s = "You're out for this question.";
  } else if (state.rank != null) {
    if (!state.decided) { cls = "queued"; b = "Sent"; s = "Checking who was first…"; }
    else if (state.rank === 1) { cls = "first"; b = "First"; s = answerText(); }
    else { cls = "queued"; b = ord(state.rank); s = state.winner ? `${state.winner} was first. You're up if they miss.` : "You're in the queue."; }
  } else if (state.teammate) {
    cls = "queued"; b = "Team"; s = `${state.teammate} buzzed for your team.`;
  } else if (state.phase === "locked") {
    cls = "locked"; b = "Locked"; s = state.winner ? `${state.winner} buzzed first.` : "Waiting for the next question.";
  } else if (state.phase === "armed") {
    cls = "armed"; b = "Wait"; s = "Question in progress. Buzzing early locks you out.";
  } else if (isLive()) {
    cls = "open"; b = "Buzz"; s = state.phase === "answering" && state.winner ? `${state.winner} buzzed. Tap to queue.` : "Tap anywhere.";
  } else if (state.mode === "armed" && state.phase === "open") {
    cls = "armed"; b = "Ready"; s = "Get ready.";
  } else {
    cls = "other"; b = "…"; s = "";
  }
  pad.className = cls;
  big.textContent = b;
  small.textContent = s;
}

/** What the fastest player sees: a countdown when the host uses the answer timer. */
function answerText() {
  if (state.timeUp) return "Time's up.";
  const end = state.answerEndsAt ? sync.toLocal(state.answerEndsAt) : null;
  if (end == null) return "You were fastest. Answer now.";
  return `Answer now · ${Math.max(0, Math.ceil((end - performance.now()) / 1000))} s`;
}
// Keep the countdown ticking.
setInterval(() => {
  if (state && state.rank === 1 && state.answerEndsAt && !state.timeUp) render();
}, 250);

// ---------- helpers ----------
function vibrate(p) {
  try { navigator.vibrate && navigator.vibrate(p); } catch {}
}
function round(x) {
  return x == null || !Number.isFinite(x) ? null : Math.round(x * 10) / 10;
}
async function keepAwake() {
  // Wake Lock only works on HTTPS/localhost; on plain LAN HTTP we can't force it.
  try {
    if ("wakeLock" in navigator) {
      await navigator.wakeLock.request("screen");
      document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "visible") navigator.wakeLock.request("screen").catch(() => {});
      });
    }
  } catch {}
}

// ---------- motion ----------
const reduceMotion = matchMedia("(prefers-reduced-motion: reduce)").matches;
function tapWave(ev) {
  if (reduceMotion) return;
  const w = document.createElement("span");
  w.className = "wave";
  w.style.left = (ev.clientX ?? innerWidth / 2) + "px";
  w.style.top = (ev.clientY ?? innerHeight / 2) + "px";
  $("fx").appendChild(w);
  w.addEventListener("animationend", () => w.remove());
  const f = $("flash");
  f.classList.remove("on"); void f.offsetWidth; f.classList.add("on");
}
// Animate the big word whenever the state or the word changes.
let lastCls = "", lastWord = "";
function animateWord() {
  const cls = [...pad.classList].find((c) => c !== "pressed") || "";
  const word = big.textContent;
  if (cls === lastCls && word === lastWord) return;
  lastCls = cls; lastWord = word;
  const kind = cls === "first" ? "pop" : cls === "false" ? "shake" : "swap";
  big.classList.remove("swap", "pop", "shake"); small.classList.remove("swap");
  void big.offsetWidth;
  big.classList.add(kind); small.classList.add("swap");
}
const mo = new MutationObserver(animateWord);
mo.observe(pad, { attributes: true, attributeFilter: ["class"] });
mo.observe(big, { childList: true, characterData: true, subtree: true });

// Rejoin automatically on reload. Must run last: everything above has to be initialised first.
window.addEventListener("error", (e) => diag("js error: " + e.message + " @" + e.lineno));
window.addEventListener("unhandledrejection", (e) => diag("promise error: " + (e.reason && e.reason.message || e.reason)));
window.__buzzerLoaded = true;
diag("page loaded");
if (localStorage.getItem("buzz.token") && $("name").value) start();
