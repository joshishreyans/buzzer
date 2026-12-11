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

// ---------- render ----------
const PHASE = {
  locked: { label: "Locked", color: "#5C5C62" },
  armed: { label: "Armed — reading", color: "#FFD60A" },
  open: { label: "Open", color: "#FF3B30" },
  answering: { label: "Answering", color: "#30D158" },
};
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const ICON_X = `<svg class="i" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>`;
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
  } else if (S.decided && S.reactionMs != null) {
    html = `${(S.reactionMs / 1000).toFixed(2)} s<small>to buzz</small>`;
  }
  if (t.dataset.h !== html) { t.dataset.h = html; t.innerHTML = html; }
}
requestAnimationFrame(tick);

let prevScores = new Map();
let prevWinnerId = null;

function update(m) {
  S = m;
  clockOffset = m.serverNow - performance.now();

  // Sounds: one when a winner is decided, a short blip for later queue entries.
  if (m.decided && !prevDecided) beep(880, 260);
  else if (m.queue.length > prevQueueLen && prevDecided) beep(520, 90);
  prevDecided = m.decided; prevQueueLen = m.queue.length;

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
      <li class="${i === 0 && m.decided ? "first" : ""}" style="--i:${i}">
        <span class="rank">${i + 1}</span>
        <span class="q-name">${esc(q.name)}${q.team ? `<span class="q-team">${esc(q.team)}</span>` : ""}${
          q.source !== "synced" ? `<span class="q-warn" title="${q.source === "clamped" ? "This phone's tap time looked off, so it was limited to what its network allows" : "This phone's clock wasn't synced, so its tap time was estimated from ping"}">${ICON_WARN}${q.source === "clamped" ? "adjusted" : "estimated"}</span>` : ""}</span>
        <span class="q-gap">${i === 0 ? (m.decided ? "first" : "—") : "+" + fmt(q.gapMs)}</span>
      </li>`).join("");
  }

  const anyQueue = m.phase === "answering" && m.queue.length;
  $("btnCorrect").disabled = !anyQueue;
  $("btnWrong").disabled = !anyQueue;
  $("btnOpen").disabled = m.phase === "open" || m.phase === "answering" || m.mode === "free" && m.phase !== "locked";
  $("btnLock").disabled = m.phase === "locked";

  // Join card
  const url = m.joinUrls?.[0];
  $("joinUrl").textContent = url ? url.replace(/^http:\/\//, "").replace(/\/$/, "") : "No network found";
  $("joinAlt").textContent = (m.joinUrls ?? []).slice(1).map((u) => u.replace(/^http:\/\//, "")).join("  ·  ");
  if (m.qrSvg && $("qr").dataset.src !== url) {
    $("qr").innerHTML = m.qrSvg; // generated by our own server from our own URL
    $("qr").dataset.src = url;
  }

  // Scoreboard: teams if players have teams, otherwise players.
  const totals = new Map();
  for (const p of m.players) {
    const k = p.team || p.name;
    totals.set(k, (totals.get(k) ?? 0) + p.score);
  }
  const board = [...totals.entries()].sort((a, b) => b[1] - a[1]);
  const max = Math.max(1, ...board.map(([, v]) => v));
  const sb = $("scoreboard");
  const before = new Map([...sb.querySelectorAll("li[data-k]")].map((li) => [li.dataset.k, li.getBoundingClientRect().top]));
  sb.innerHTML = board.map(([k, v], i) => `
    <li data-k="${esc(k)}" class="${i === 0 && v > 0 ? "lead" : ""}"><span class="bar" style="width:${Math.max(0, (v / max) * 100)}%"></span>
      <span class="pos">${i + 1}</span><span class="nm">${esc(k)}</span><span class="pts">${v}</span></li>`).join("")
    || `<li class="empty">No players yet</li>`;
  for (const li of sb.querySelectorAll("li[data-k]")) {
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
        <td><span class="pname">${esc(p.name)}</span>${p.team ? `<span class="pteam">${esc(p.team)}</span>` : ""}</td>
        <td><span class="net ${net[0]}">${net[1]}</span></td>
        <td class="num">${p.connected ? Math.round(p.rtt) + " ms" : "—"}</td>
        <td class="num"><input class="score" data-id="${p.id}" value="${p.score}" aria-label="Score for ${esc(p.name)}"></td>
        <td><button class="kick" data-kick="${p.id}" title="Remove ${esc(p.name)}" aria-label="Remove ${esc(p.name)}">${ICON_X}</button></td></tr>`;
    }).join("") || `<tr><td colspan="5" class="empty">Nobody has joined yet</td></tr>`;
    if ($("players").dataset.h !== rows) { $("players").dataset.h = rows; $("players").innerHTML = rows; }
  }

  if (!settingsLoaded) {
    $("sPoints").value = m.settings.points;
    $("sWrong").value = m.settings.wrongPenalty;
    $("sFalse").value = m.settings.falseStartMs;
    $("sLead").value = m.settings.openLeadMs;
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
      `<li style="--i:${i}"><span>${i + 1}. ${esc(q.name)}</span><span>${i === 0 ? "first" : "+" + fmt(q.gapMs)}</span></li>`).join("")}</ol>`;
  } else if (m.qrSvg) {
    side = `<div class="qr">${m.qrSvg}</div><div class="url">${esc(url.replace(/^http:\/\//, "").replace(/\/$/, ""))}</div>`;
  } else {
    side = "";
  }
  if ($("projSide").dataset.h !== side) { $("projSide").dataset.h = side; $("projSide").innerHTML = side; }
  $("projBoard").innerHTML = board.slice(0, 8).map(([k, v], i) =>
    `<div class="${i === 0 && v > 0 ? "lead" : ""}"><span>${esc(k)}</span><b>${v}</b></div>`).join("");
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
  const btn = e.target.closest?.("[data-kick]");
  if (btn && confirm("Remove this player?")) act("kick", { id: btn.dataset.kick });
});

document.addEventListener("keydown", (e) => {
  if (e.target.tagName === "INPUT") return;
  const k = e.key.toLowerCase();
  const proj = document.body.classList.contains("projector");
  if (k === "escape") toggleProjector(false);
  else if (k === "n") $("btnReset").click();
  else if (k === "o") $("btnOpen").click();
  else if (k === "l") $("btnLock").click();
  else if (k === "c") $("btnCorrect").click();
  else if (k === "w") $("btnWrong").click();
  else if (k === "p") toggleProjector(!proj);
});
