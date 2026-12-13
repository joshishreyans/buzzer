import { SOUNDS, calibrate, play } from "./sounds.js";
import { COLORS, EMOJIS } from "./looks.js";

const hex = (i) => COLORS[i]?.hex ?? "transparent";
const emo = (i) => EMOJIS[i] ?? "";

// Measure each buzz sound once so they all play at the same loudness.
let levels = null;
calibrate().then((l) => { levels = l; }, () => {});
const $ = (id) => document.getElementById(id);
let ws = null;
let S = null; // latest hostState
let prevQueueLen = 0;
let prevDecided = false;
let settingsLoaded = false;

function connect() {
  ws = new WebSocket(`ws://${location.host}/`);
  ws.onopen = () => {
    $("conn").textContent = "live";
    $("conn").style.color = "#30D158";
    ws.send(JSON.stringify({ type: "hello", role: "host" }));
  };
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.type === "hostState") update(m);
    if (m.type === "error") alert(m.message);
  };
  ws.onclose = () => {
    $("conn").textContent = "disconnected — is the buzzer still running?";
    $("conn").style.color = "#FF3B30";
    setTimeout(connect, 800);
  };
}
connect();

function act(op, extra = {}) {
  if (ws && ws.readyState === 1) ws.send(JSON.stringify({ type: "action", op, ...extra }));
}

// ---------- sound (played on the laptop so it's the same for everyone) ----------
let actx = null;
function beep(freq = 880, ms = 220) {
  if (!$("sSound").checked) return;
  try {
    actx ||= new AudioContext();
    const o = actx.createOscillator(), g = actx.createGain();
    o.type = "square"; o.frequency.value = freq;
    g.gain.setValueAtTime(0.18, actx.currentTime);
    g.gain.exponentialRampToValueAtTime(0.001, actx.currentTime + ms / 1000);
    o.connect(g).connect(actx.destination);
    o.start(); o.stop(actx.currentTime + ms / 1000);
  } catch {}
}
document.addEventListener("pointerdown", () => { actx ||= new AudioContext(); }, { once: true });

function playSound(i) {
  if (!$("sSound").checked) return;
  try {
    actx ||= new AudioContext();
    const n = i % SOUNDS.length;
    play(actx, n, levels?.[n] ?? 1);
  } catch {}
}
const ICON_SND = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M11 5 6 9H2v6h4l5 4V5z"/><path d="M15.5 8.5a5 5 0 0 1 0 7"/></svg>`;

// ---------- render ----------
const PHASE = {
  locked: { label: "Locked", color: "#5C5C62" },
  armed: { label: "Armed — reading", color: "#FFD60A" },
  open: { label: "Open", color: "#FF3B30" },
  answering: { label: "Answering", color: "#30D158" },
};
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const ICON_X = `<svg class="i" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>`;
const ICON_BLOCK = `<svg class="i" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><circle cx="12" cy="12" r="9"/><path d="m5.7 5.7 12.6 12.6"/></svg>`;
const ICON_WARN = `<svg class="i" style="width:13px;height:13px" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3"/><path d="M12 9v4"/><path d="M12 17h.01"/></svg>`;

// ---------- motion helpers ----------
const reduceMotion = matchMedia("(prefers-reduced-motion: reduce)").matches;
let clockOffset = 0; // server time - local performance.now()

/** Set big text with a per-letter reveal, only when it actually changes. */
function setHead(el, text) {
  if (el.dataset.t === text) return;
  el.dataset.t = text;
  if (reduceMotion) { el.textContent = text; return; }
  let i = 0;
  el.innerHTML = text.split(" ").map((w) =>
    `<span style="white-space:nowrap">${[...w].map((c) => `<span class="ch" style="--i:${i++}">${esc(c)}</span>`).join("")}</span>`).join(" ");
}
function setSub(el, html) {
  if (el.dataset.h === html) return;
  el.dataset.h = html;
  el.innerHTML = html;
  el.classList.remove("swap"); void el.offsetWidth; el.classList.add("swap");
}
function restart(el, cls) {
  el.classList.remove(cls); void el.offsetWidth; el.classList.add(cls);
}

// Live timer: counts up while buzzers are open, then freezes on the winner's reaction time.
function tick() {
  requestAnimationFrame(tick);
  if (!S) return;
  const t = $("timer");
  let html = "";
  if (S.phase === "open" && !S.queue.length && S.openAt) {
    const e = performance.now() + clockOffset - S.openAt;
    html = e < 0 ? `−${(-e / 1000).toFixed(2)} s<small>opening</small>` : `${(e / 1000).toFixed(2)} s`;
  }
  const ans = S.decided ? timerText() : null;
  let cls = "";
  if (ans) {
    html = `${ans.text}${ans.cls === "up" ? "" : "<small>to answer</small>"}`;
    cls = ans.cls;
  } else if (S.decided && S.reactionMs != null) {
    html = `${(S.reactionMs / 1000).toFixed(2)} s<small>to buzz</small>`;
  }
  if (t.dataset.h !== html) { t.dataset.h = html; t.innerHTML = html; }
  t.className = cls;
  const pt = $("projTimer"), ptext = ans ? ans.text : "";
  if (pt.textContent !== ptext) pt.textContent = ptext;
  pt.className = ans ? ans.cls : "";
}
requestAnimationFrame(tick);

let prevScores = new Map();
let prevWinnerId = null;
let prevTimeUp = false;
let wifiLoaded = false;

/** Seconds left on the answer timer, or null when none is running. */
function answerLeft() {
  if (!S || S.phase !== "answering" || !S.answerEndsAt) return null;
  return Math.max(0, (S.answerEndsAt - (performance.now() + clockOffset)) / 1000);
}
function timerText() {
  if (S.timeUp) return { text: "Time's up", cls: "up" };
  const left = answerLeft();
  if (left == null) return null;
  return { text: `${left.toFixed(1)} s`, cls: left <= 3 ? "urgent" : "" };
}

function update(m) {
  S = m;
  clockOffset = m.serverNow - performance.now();

  // Sounds: one when a winner is decided, a short blip for later queue entries.
  if (m.decided && !prevDecided) playSound(m.queue[0]?.sound ?? 0);
  else if (m.queue.length > prevQueueLen && prevDecided) beep(520, 90);
  if (m.timeUp && !prevTimeUp) beep(140, 600);
  prevDecided = m.decided; prevQueueLen = m.queue.length; prevTimeUp = m.timeUp;

  $("modeFree").classList.toggle("sel", m.mode === "free");
  $("modeArmed").classList.toggle("sel", m.mode === "armed");
  $("modeFree").setAttribute("aria-pressed", m.mode === "free");
  $("modeArmed").setAttribute("aria-pressed", m.mode === "armed");

  const ph = PHASE[m.phase];
  $("phaseTag").textContent = ph.label;
  $("phaseTag").style.setProperty("--dot", ph.color);
  $("phaseTag").classList.toggle("live", m.phase === "open");
  $("stage").classList.toggle("open", m.phase === "open" && !m.queue.length);
  const online = m.players.filter((p) => p.connected).length;
  $("roundInfo").textContent = `${online} online · ${m.mode === "armed" ? "armed" : "free buzz"}`;

  const winner = m.decided ? m.queue[0] : null;
  let head, sub, subHtml;
  if (winner) {
    head = winner.name;
    const second = m.queue[1];
    sub = (winner.team ? winner.team + " · " : "") + (second ? `beat ${second.name} by ${fmt(second.gapMs)}` : "buzzed first");
    subHtml = (winner.team ? esc(winner.team) + " · " : "") + (second ? `beat ${esc(second.name)} by <b>${fmt(second.gapMs)}</b>` : "buzzed first");
  } else if (m.queue.length) {
    head = "Judging…"; sub = "Checking who tapped first";
  } else if (m.phase === "open") {
    head = "Buzzers open";
    sub = m.excluded.length ? `${m.excluded.length} player${m.excluded.length === 1 ? " is" : "s are"} out this question` : "First tap wins";
  } else if (m.phase === "armed") {
    head = "Read the question"; sub = "Press Open when you're done — early buzzes get locked out";
  } else {
    head = m.players.length ? "Ready" : "Waiting for players";
    sub = m.players.length ? "Press Next question to start" : "Scan the QR code to join";
  }
  setHead($("headline"), head);
  setSub($("subline"), subHtml ?? esc(sub));
  $("sweep").classList.toggle("on", !!winner);
  if (winner && !prevWinnerId) restart($("projFlash"), "on");
  prevWinnerId = winner ? winner.id : null;

  const queueKey = m.queue.map((q) => q.id + ":" + Math.round(q.gapMs)).join(",") + m.decided;
  if ($("queue").dataset.key !== queueKey) {
    $("queue").dataset.key = queueKey;
    $("queue").innerHTML = m.queue.map((q, i) => `
      <li class="${i === 0 && m.decided ? "first" : ""}" style="--i:${i};--c:${hex(q.color)}">
        <span class="rank">${i + 1}</span>
        <span class="q-name"><i class="emo">${emo(q.emoji)}</i>${esc(q.name)}${q.team ? `<span class="q-team">${esc(q.team)}</span>` : ""}${
          q.source !== "synced" ? `<span class="q-warn" title="${q.source === "clamped" ? "This phone's tap time looked off, so it was limited to what its network allows" : "This phone's clock wasn't synced, so its tap time was estimated from ping"}">${ICON_WARN}${q.source === "clamped" ? "adjusted" : "estimated"}</span>` : ""}</span>
        <span class="q-gap">${i === 0 ? (m.decided ? "first" : "—") : "+" + fmt(q.gapMs)}</span>
      </li>`).join("");
  }

  const anyQueue = m.phase === "answering" && m.queue.length;
  $("btnUndo").disabled = !m.undo;
  $("btnUndo").title = m.undo ? `Undo: ${m.undo}` : "Nothing to undo";
  $("btnCorrect").disabled = !anyQueue;
  $("btnWrong").disabled = !anyQueue;
  $("btnOpen").disabled = m.phase === "open" || m.phase === "answering" || m.mode === "free" && m.phase !== "locked";
  $("btnLock").disabled = m.phase === "locked";

  // Question card (host) and question on the projector
  const qv = m.question;
  $("qCard").hidden = !qv;
  $("stage").classList.toggle("has-q", !!qv);
  document.body.classList.toggle("has-q", !!qv?.q);
  if (qv) {
    $("qNum").textContent = qv.done ? "All questions done" : qv.q ? `Question ${qv.n} of ${qv.total}` : `${qv.total} questions ready`;
    $("qText").textContent = qv.q ?? (qv.done ? "That was the last question." : "Press Next question to show question 1.");
    $("qAns").hidden = !qv.q;
    $("qAns").classList.toggle("revealed", qv.revealed);
    $("qAnsText").textContent = qv.a || "(no answer in the list)";
    $("qNextUp").textContent = qv.next ? `Next: ${qv.next}` : "";
    $("qPrev").disabled = qv.n <= 0;
    $("qNext").disabled = qv.done;
  }
  $("btnReveal").disabled = !qv?.q;
  $("btnReveal").firstChild.textContent = qv?.revealed ? "Hide answer" : "Reveal";
  $("qStatus").textContent = qv ? `${qv.total} question${qv.total === 1 ? "" : "s"} loaded` : "No questions loaded";
  $("btnQClear").disabled = !qv;
  $("projQ").hidden = !qv?.q;
  if (qv?.q) {
    $("projQ").querySelector(".pq-n").textContent = `Question ${qv.n} of ${qv.total}`;
    $("projQ").querySelector(".pq-t").textContent = qv.q;
    const pa = $("projQ").querySelector(".pq-a"), at = qv.revealed ? qv.a : "";
    if (pa.textContent !== at) { pa.textContent = at; restart(pa, "in"); }
  }

  renderPodium(m);

  // Join card
  const url = m.joinUrls?.[0];
  $("joinUrl").textContent = url ? url.replace(/^http:\/\//, "").replace(/\/$/, "") : "No network found";
  $("joinAlt").textContent = (m.joinUrls ?? []).slice(1).map((u) => u.replace(/^http:\/\//, "")).join("  ·  ");
  if (m.qrSvg && $("qr").dataset.src !== url) {
    $("qr").innerHTML = m.qrSvg; // generated by our own server from our own URL
    $("qr").dataset.src = url;
  }

  // Wi-Fi join QR (step 1) above the game QR (step 2)
  const wifiOn = !!(m.wifi && m.wifiQrSvg);
  $("wifiJoin").hidden = !wifiOn;
  $("joinStep").hidden = !wifiOn;
  if (wifiOn && $("wifiQr").dataset.src !== m.wifiQrSvg) {
    $("wifiQr").innerHTML = m.wifiQrSvg; // generated by our own server
    $("wifiQr").dataset.src = m.wifiQrSvg;
  }
  $("wifiName").textContent = m.wifi ? m.wifi.ssid : "";
  if (!wifiLoaded) {
    $("sSsid").value = m.wifi?.ssid ?? "";
    $("sPass").value = m.wifi?.password ?? "";
    wifiLoaded = true;
  }

  // Scoreboard: teams if players have teams, otherwise players.
  const totals = new Map();
  const soundFor = new Map();
  const lookFor = new Map();
  for (const p of m.players) {
    const k = p.team || p.name;
    totals.set(k, (totals.get(k) ?? 0) + p.score);
    if (!soundFor.has(k)) soundFor.set(k, [p.soundKey, p.sound]);
    if (!lookFor.has(k)) lookFor.set(k, p);
  }
  const board = [...totals.entries()].sort((a, b) => b[1] - a[1]);
  const max = Math.max(1, ...board.map(([, v]) => v));
  const sb = $("scoreboard");
  const missingSounds = new Set(S?.missingSounds ?? []);
  const sbHtml = board.map(([k, v], i) => `
    <li data-k="${esc(k)}" class="${i === 0 && v > 0 ? "lead" : ""}" style="--c:${hex(lookFor.get(k).color)}"><span class="bar" style="width:${Math.max(0, (v / max) * 100)}%"></span>
      <span class="pos">${i + 1}</span><span class="nm"><i class="emo">${emo(lookFor.get(k).emoji)}</i>${esc(k)}</span>
      <label class="snd" title="Buzz sound for ${esc(k)}">${ICON_SND}<select data-snd="${esc(soundFor.get(k)[0])}" aria-label="Buzz sound for ${esc(k)}">${
        SOUNDS.map((s, n) => `<option value="${n}"${n === soundFor.get(k)[1] ? " selected" : ""}>${esc(s.name)}${missingSounds.has(n) ? " (beep)" : ""}</option>`).join("")}</select></label>
      <span class="pts">${v}</span></li>`).join("")
    || `<li class="empty">No players yet</li>`;
  // Rebuild only on change, and never while a sound menu is open.
  const sbChanged = sb.dataset.h !== sbHtml && !sb.contains(document.activeElement);
  const before = new Map([...sb.querySelectorAll("li[data-k]")].map((li) => [li.dataset.k, li.getBoundingClientRect().top]));
  if (sbChanged) { sb.dataset.h = sbHtml; sb.innerHTML = sbHtml; }
  for (const li of sbChanged ? sb.querySelectorAll("li[data-k]") : []) {
    const k = li.dataset.k, v = totals.get(k) ?? 0, old = prevScores.get(k);
    if (old != null && v !== old) li.classList.add(v > old ? "bump" : "drop");
    const top = before.get(k);
    if (top != null && !reduceMotion) {
      const dy = top - li.getBoundingClientRect().top;
      if (dy) {
        li.style.transition = "none";
        li.style.transform = `translateY(${dy}px)`;
        requestAnimationFrame(() => { li.style.transition = ""; li.style.transform = ""; });
      }
    }
  }
  prevScores = new Map(totals);

  // Players table (don't clobber a score being edited)
  if (!document.activeElement?.classList.contains("score")) {
    // Only rebuild when something changed, so a click on Remove is not lost mid-update.
    const rows = m.players.map((p) => {
      const net = !p.connected ? ["off", "Offline"] : p.synced ? ["good", "Good"] : ["weak", "Weak"];
      return `<tr>
        <td><span class="pname"><i class="emo">${emo(p.emoji)}</i>${esc(p.name)}</span>${p.team ? `<span class="pteam">${esc(p.team)}${p.captain ? " · captain" : ""}</span>` : ""}</td>
        <td><span class="net ${net[0]}">${net[1]}</span></td>
        <td class="num">${p.connected ? Math.round(p.rtt) + " ms" : "—"}</td>
        <td class="num"><input class="score" data-id="${p.id}" value="${p.score}" aria-label="Score for ${esc(p.name)}"></td>
        <td class="acts"><button class="kick" data-kick="${p.id}" title="Remove ${esc(p.name)} (they can join again)" aria-label="Remove ${esc(p.name)}">${ICON_X}</button><button class="kick block" data-block="${p.id}" title="Block ${esc(p.name)}'s phone (it can't join until you unblock it)" aria-label="Block ${esc(p.name)}">${ICON_BLOCK}</button></td></tr>`;
    }).join("") || `<tr><td colspan="5" class="empty">Nobody has joined yet</td></tr>`;
    if ($("players").dataset.h !== rows) { $("players").dataset.h = rows; $("players").innerHTML = rows; }
  }

  // Blocked phones
  const blocked = m.blocked ?? [];
  $("blockedBox").hidden = !blocked.length;
  const bl = blocked.map((b) => `<li><span>${esc(b.name)}<span class="ip">${esc(b.ip)}</span></span><button class="b" data-unblock="${esc(b.ip)}">Unblock</button></li>`).join("");
  if ($("blockedList").dataset.h !== bl) { $("blockedList").dataset.h = bl; $("blockedList").innerHTML = bl; }

  if (!settingsLoaded) {
    $("sPoints").value = m.settings.points;
    $("sWrong").value = m.settings.wrongPenalty;
    $("sFalse").value = m.settings.falseStartMs;
    $("sLead").value = m.settings.openLeadMs;
    $("sAnswer").value = m.settings.answerSec;
    $("sAutoWrong").checked = m.settings.autoWrong;
    $("sTeamBuzz").checked = m.settings.teamBuzz;
    settingsLoaded = true;
  }
  $("log").innerHTML = m.log.slice().reverse().map(esc).join("<br>");

  // Projector view
  $("projPhase").style.setProperty("--dot", ph.color);
  $("projPhase").textContent = ph.label;
  $("projUrlTop").textContent = url && (winner || m.queue.length) ? `Join: ${url.replace(/^http:\/\//, "").replace(/\/$/, "")}` : "";
  setHead($("projHead"), head);
  $("projSub").textContent = sub + (winner && m.reactionMs != null ? ` · ${(m.reactionMs / 1000).toFixed(2)} s` : "");
  let side = "";
  if (winner || m.queue.length) {
    side = `<ol id="projQueue">${m.queue.slice(0, 6).map((q, i) =>
      `<li style="--i:${i};--c:${hex(q.color)}"><span>${i + 1}. ${emo(q.emoji)} ${esc(q.name)}</span><span>${i === 0 ? "first" : "+" + fmt(q.gapMs)}</span></li>`).join("")}</ol>`;
  } else if (m.qrSvg && wifiOn) {
    side = `<div class="pair">
      <div><div class="cap">1 · Join the Wi-Fi</div><div class="qr">${m.wifiQrSvg}</div><div class="url">${esc(m.wifi.ssid)}</div></div>
      <div><div class="cap">2 · Join the game</div><div class="qr">${m.qrSvg}</div><div class="url">${esc(url.replace(/^http:\/\//, "").replace(/\/$/, ""))}</div></div>
    </div>`;
  } else if (m.qrSvg) {
    side = `<div class="qr">${m.qrSvg}</div><div class="url">${esc(url.replace(/^http:\/\//, "").replace(/\/$/, ""))}</div>`;
  } else {
    side = "";
  }
  if ($("projSide").dataset.h !== side) { $("projSide").dataset.h = side; $("projSide").innerHTML = side; }
  $("projBoard").innerHTML = board.slice(0, 8).map(([k, v], i) =>
    `<div class="${i === 0 && v > 0 ? "lead" : ""}" style="--c:${hex(lookFor.get(k).color)}"><span>${emo(lookFor.get(k).emoji)} ${esc(k)}</span><b>${v}</b></div>`).join("");
}

// ---------- podium ----------
let podiumKey = null;
let podiumSoundTimer = null;
function renderPodium(m) {
  const r = m.results;
  const box = $("podium");
  if (!r) {
    box.hidden = true;
    podiumKey = null;
    clearTimeout(podiumSoundTimer);
    return;
  }
  const key = JSON.stringify(r);
  if (key === podiumKey) return;
  const opening = podiumKey === null;
  podiumKey = key;
  box.hidden = false;
  const st = r.standings;
  const ord = (n) => n + (["th", "st", "nd", "rd"][(n % 100 - 20) % 10] || ["th", "st", "nd", "rd"][n % 100] || "th");
  const step = (g, pos) => g ? `
    <div class="pd-step p${pos}" style="--c:${hex(g.color)}">
      <div class="who"><div class="e">${emo(g.emoji)}</div><div class="n">${esc(g.name)}</div>
        ${g.members.length ? `<div class="m">${esc(g.members.join(", "))}</div>` : ""}<div class="s">${g.score} pts</div></div>
      <div class="block">${g.place}</div>
    </div>` : "";
  // Second on the left, first in the middle, third on the right.
  $("pdStage").innerHTML = st.length ? step(st[1], 2) + step(st[0], 1) + step(st[2], 3) : `<div class="pd-empty">Nobody played yet.</div>`;
  $("pdRest").innerHTML = st.slice(3, 12).map((g) => `<span>${ord(g.place)} <b>${emo(g.emoji)} ${esc(g.name)}</b> ${g.score}</span>`).join("");
  $("pdAwards").innerHTML = r.awards.map((a, i) => `
    <div class="award" style="--c:${hex(a.color)};--i:${i}"><div class="t">${esc(a.title)}</div>
      <div class="w">${emo(a.emoji)} ${esc(a.name)}</div><div class="d">${esc(a.detail)}</div></div>`).join("");
  if (!opening) {
    // Scores changed while showing: update in place, no second reveal.
    for (const el of box.querySelectorAll(".pd-step, .pd-rest, .award")) el.style.animation = "none", el.style.opacity = "1", el.style.transform = "none";
    return;
  }
  // Confetti in the winners' colours when first place lands, and their buzz sound.
  const colors = st.slice(0, 3).map((g) => hex(g.color));
  $("confetti").innerHTML = reduceMotion || !st.length ? "" : Array.from({ length: 90 }, () => {
    const c = colors[Math.floor(Math.random() * colors.length)] ?? "#fff";
    return `<i style="left:${Math.random() * 100}%;--c:${c};--d:${(2.6 + Math.random() * 2.4).toFixed(2)}s;--w:${(3.2 + Math.random() * 1.2).toFixed(2)}s;` +
      `--x:${Math.round(Math.random() * 30 - 15)}vw;--r:${Math.round(Math.random() * 1080 - 540)}deg"></i>`;
  }).join("");
  clearTimeout(podiumSoundTimer);
  const top = st[0] && m.players.find((p) => (p.team || p.name) === st[0].name);
  if (top) podiumSoundTimer = setTimeout(() => playSound(top.sound), 3100);
}

// ---------- questions ----------
async function uploadQuestions(text) {
  if (S?.question && !confirm("Replace the questions that are loaded now?")) return false;
  try {
    const r = await fetch("/host/questions", { method: "POST", body: text, headers: { "content-type": "text/plain; charset=utf-8" } });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) { alert(j.error || "Couldn't load the questions."); return false; }
    if (!j.count) alert("No questions found. Put one question per line, with the answer after a | or a tab.");
    return true;
  } catch {
    alert("Couldn't reach the buzzer. Is it still running?");
    return false;
  }
}

function fmt(ms) {
  return ms < 1000 ? `${Math.max(0, Math.round(ms))} ms` : `${(ms / 1000).toFixed(2)} s`;
}

// ---------- controls ----------
const current = () => (S && S.phase === "answering" ? S.queue[0]?.id : null);
$("btnReset").onclick = () => act("reset");
$("btnOpen").onclick = () => act("open");
$("btnLock").onclick = () => act("lock");
$("btnCorrect").onclick = () => current() && act("correct", { id: current() });
$("btnWrong").onclick = () => current() && act("wrong", { id: current() });
$("modeFree").onclick = () => act("setMode", { mode: "free" });
$("modeArmed").onclick = () => act("setMode", { mode: "armed" });
$("btnSave").onclick = () => act("settings", {
  points: $("sPoints").value, wrongPenalty: $("sWrong").value,
  falseStartMs: $("sFalse").value, openLeadMs: $("sLead").value,
  answerSec: $("sAnswer").value, autoWrong: $("sAutoWrong").checked, teamBuzz: $("sTeamBuzz").checked,
});
$("btnUndo").onclick = () => act("undo");
$("blockedList").addEventListener("click", (e) => {
  const b = e.target.closest?.("[data-unblock]");
  if (b) act("unblock", { ip: b.dataset.unblock });
});
$("btnReveal").onclick = () => act("reveal");
$("qPrev").onclick = () => S?.question && act("question", { i: S.question.n - 2 });
$("qNext").onclick = () => S?.question && act("question", { i: S.question.n });
$("btnQFile").onclick = () => $("qFile").click();
$("qFile").onchange = async (e) => {
  const file = e.target.files[0];
  e.target.value = "";
  if (!file) return;
  if (file.size > 256 * 1024) return alert("That file is too big (limit 256 KB).");
  await uploadQuestions(await file.text());
};
$("btnQPaste").onclick = () => { $("qPasteBox").hidden = !$("qPasteBox").hidden; if (!$("qPasteBox").hidden) $("qPaste").focus(); };
$("btnQLoad").onclick = async () => {
  if (await uploadQuestions($("qPaste").value)) { $("qPaste").value = ""; $("qPasteBox").hidden = true; }
};
$("btnQClear").onclick = () => confirm("Remove the question list?") && act("clearQuestions");
$("resBtn").onclick = () => act("podium");
$("pdClose").onclick = () => act("podium", { on: false });
$("btnNew").onclick = () =>
  confirm("Start a new game? This removes every player and score. Settings and Wi-Fi are kept.") && act("newGame");
$("btnWifi").onclick = () => act("setWifi", { ssid: $("sSsid").value, password: $("sPass").value });
$("scoreboard").addEventListener("change", (e) => {
  const sel = e.target.closest?.("select[data-snd]");
  if (!sel) return;
  act("setSound", { key: sel.dataset.snd, sound: +sel.value });
  playSound(+sel.value); // preview
  sel.blur();
});
$("btnZero").onclick = () => confirm("Set every score to 0?") && act("resetScores");
$("btnCsv").onclick = () => {
  if (!S) return;
  const rows = [["Name", "Team", "Score"], ...S.players.map((p) => [p.name, p.team, p.score])];
  const csv = rows.map((r) => r.map((c) => `"${String(c).replace(/"/g, '""')}"`).join(",")).join("\r\n");
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([csv], { type: "text/csv" }));
  a.download = `buzzer-scores-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-")}.csv`;
  a.click();
};
const toggleProjector = (on) => {
  document.body.classList.toggle("projector", on);
  if (on) document.documentElement.requestFullscreen?.().catch(() => {});
  else if (document.fullscreenElement) document.exitFullscreen?.().catch(() => {});
};
$("projBtn").onclick = () => toggleProjector(true);
$("projExit").onclick = () => toggleProjector(false);
document.addEventListener("fullscreenchange", () => {
  if (!document.fullscreenElement) document.body.classList.remove("projector");
});

$("players").addEventListener("change", (e) => {
  const id = e.target.dataset?.id;
  if (id) act("setScore", { id, score: e.target.value });
});
$("players").addEventListener("click", (e) => {
  const name = (id) => S?.players.find((p) => p.id === id)?.name ?? "this player";
  const kick = e.target.closest?.("[data-kick]");
  if (kick && confirm(`Remove ${name(kick.dataset.kick)}? They can scan the QR code and join again.`)) act("kick", { id: kick.dataset.kick });
  const block = e.target.closest?.("[data-block]");
  if (block && confirm(`Block ${name(block.dataset.block)}? Their phone can't join again until you unblock it.`)) act("kick", { id: block.dataset.block, block: true });
});

document.addEventListener("keydown", (e) => {
  if (["INPUT", "TEXTAREA", "SELECT"].includes(e.target.tagName)) return;
  const k = e.key.toLowerCase();
  if ((e.ctrlKey || e.metaKey) && k === "z") { e.preventDefault(); $("btnUndo").click(); return; }
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  const proj = document.body.classList.contains("projector");
  if (k === "escape") toggleProjector(false);
  else if (k === "n") $("btnReset").click();
  else if (k === "o") $("btnOpen").click();
  else if (k === "l") $("btnLock").click();
  else if (k === "c") $("btnCorrect").click();
  else if (k === "w") $("btnWrong").click();
  else if (k === "u") $("btnUndo").click();
  else if (k === "p") toggleProjector(!proj);
  else if (k === "a") $("btnReveal").click();
  else if (k === "r") $("resBtn").click();
  else if (k === "arrowleft") $("qPrev").click();
  else if (k === "arrowright") $("qNext").click();
});
