// Synthesize the two built-in buzz sounds (original, no samples, so they can live in git).
// Usage: node scripts/make-buzzers.mjs   (needs ffmpeg on PATH to encode MP3)
import { writeFileSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";

const RATE = 44100;

function wav(samples) {
  const buf = Buffer.alloc(44 + samples.length * 2);
  buf.write("RIFF", 0); buf.writeUInt32LE(36 + samples.length * 2, 4); buf.write("WAVE", 8);
  buf.write("fmt ", 12); buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(RATE, 24); buf.writeUInt32LE(RATE * 2, 28); buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34);
  buf.write("data", 36); buf.writeUInt32LE(samples.length * 2, 40);
  samples.forEach((s, i) => buf.writeInt16LE(Math.round(Math.max(-1, Math.min(1, s)) * 32767), 44 + i * 2));
  return buf;
}

function normalize(x, peak = 0.89) {
  const m = x.reduce((a, v) => Math.max(a, Math.abs(v)), 0) || 1;
  return x.map((v) => (v / m) * peak);
}

// Classic game-show buzzer: two detuned buzzy tones a fifth apart, hard on, short fade.
function classic() {
  const len = 0.85, n = Math.round(len * RATE), out = new Float64Array(n);
  const saw = (f, t) => 2 * ((f * t) % 1) - 1;
  const sq = (f, t) => (((f * t) % 1) < 0.5 ? 1 : -1);
  for (let i = 0; i < n; i++) {
    const t = i / RATE;
    const env = Math.min(1, t / 0.008) * Math.min(1, (len - t) / 0.06);
    const s = 0.5 * saw(110, t) + 0.35 * saw(110.8, t) + 0.3 * sq(165, t) + 0.2 * saw(220.5, t);
    out[i] = Math.tanh(s * 1.6) * env; // soft clip for that rasp
  }
  // gentle low-pass so it isn't painful on laptop speakers
  let y = 0;
  for (let i = 0; i < n; i++) { y += 0.35 * (out[i] - y); out[i] = y; }
  return normalize(Array.from(out));
}

// Two-strike bell: "ding-ding" with inharmonic partials and long decay.
function dingDing() {
  const len = 1.6, n = Math.round(len * RATE), out = new Float64Array(n);
  const partials = [[1, 1, 1.4], [2.76, 0.45, 0.9], [5.4, 0.22, 0.5], [8.93, 0.1, 0.3]];
  for (const [start, f0] of [[0, 1046.5], [0.22, 1318.5]]) {
    for (let i = Math.round(start * RATE); i < n; i++) {
      const t = i / RATE - start;
      const attack = Math.min(1, t / 0.003);
      let s = 0;
      for (const [ratio, amp, decay] of partials) s += amp * Math.exp(-t / (decay * 0.45)) * Math.sin(2 * Math.PI * f0 * ratio * t);
      out[i] += s * attack;
    }
  }
  for (let i = 0; i < n; i++) out[i] *= Math.min(1, (len - i / RATE) / 0.1);
  return normalize(Array.from(out));
}

for (const [name, make] of [["buzzer-classic", classic], ["buzzer-ding", dingDing]]) {
  const tmp = join(tmpdir(), `${name}.wav`);
  writeFileSync(tmp, wav(make()));
  const out = join(import.meta.dirname, "..", "client", "sounds", `${name}.mp3`);
  execFileSync("ffmpeg", ["-y", "-loglevel", "error", "-i", tmp, "-codec:a", "libmp3lame", "-b:a", "128k", "-ac", "1", out]);
  rmSync(tmp);
  console.log("wrote", out);
}
