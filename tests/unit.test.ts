import { test } from "node:test";
import assert from "node:assert/strict";
import { judgeBuzz, rank, settleWindow, CLAMP_TOLERANCE_MS } from "../server/judge.ts";
import { ClockSync } from "../shared/clock-sync.js";

test("trusted synced timestamp is used as-is", () => {
  const j = judgeBuzz({ playerId: "a", claimed: 980, synced: true, arrival: 1000, rtt: 40 });
  assert.equal(j.t, 980);
  assert.equal(j.source, "synced");
});

test("timestamp claiming to be impossibly early is clamped", () => {
  const j = judgeBuzz({ playerId: "a", claimed: 500, synced: true, arrival: 1000, rtt: 20 });
  assert.equal(j.t, 1000 - (20 + CLAMP_TOLERANCE_MS));
  assert.equal(j.source, "clamped");
});

test("timestamp in the future is clamped to arrival", () => {
  const j = judgeBuzz({ playerId: "a", claimed: 1200, synced: true, arrival: 1000, rtt: 20 });
  assert.equal(j.t, 1000);
});

test("unsynced client falls back to arrival - rtt/2", () => {
  const j = judgeBuzz({ playerId: "a", claimed: 990, synced: false, arrival: 1000, rtt: 30 });
  assert.equal(j.t, 985);
  assert.equal(j.source, "estimated");
});

test("slower network but earlier tap wins", () => {
  const fast = judgeBuzz({ playerId: "fast", claimed: 1003, synced: true, arrival: 1005, rtt: 4 });
  const slow = judgeBuzz({ playerId: "slow", claimed: 1000, synced: true, arrival: 1060, rtt: 120 });
  assert.deepEqual(rank([fast, slow]).map((b) => b.playerId), ["slow", "fast"]);
});

test("settle window is bounded", () => {
  assert.equal(settleWindow([]), 30);
  assert.equal(settleWindow([10, 20]), 30);
  assert.equal(settleWindow([100]), 70);
  assert.equal(settleWindow([1000]), 150);
});

test("clock sync recovers offset despite jitter", () => {
  // Monte Carlo: random true offset, symmetric base delay, random jitter each way.
  let worst = 0;
  for (let trial = 0; trial < 200; trial++) {
    const trueOffset = (Math.random() - 0.5) * 1e6;
    const base = 1 + Math.random() * 40;
    const cs = new ClockSync();
    let local = 0;
    for (let i = 0; i < 24; i++) {
      local += 250;
      const up = base + Math.random() * 30;
      const down = base + Math.random() * 30;
      const t0 = local;
      const ts = t0 + trueOffset + up;
      const t1 = t0 + up + down;
      cs.addSample(t0, ts, t1);
    }
    const err = Math.abs(cs.offset! - trueOffset);
    worst = Math.max(worst, err);
    assert.ok(err <= cs.errorBound + 1e-9, `error ${err} exceeded bound ${cs.errorBound}`);
  }
  assert.ok(worst < 15, `worst offset error ${worst.toFixed(1)} ms`);
});
