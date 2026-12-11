// Plain (non-module) script so it still reports if player.js fails to load at all.
setTimeout(function () {
  if (!window.__buzzerLoaded) {
    try { fetch("/diag", { method: "POST", body: JSON.stringify({ what: "player.js never started", ua: navigator.userAgent }) }); } catch (e) {}
  }
}, 4000);
