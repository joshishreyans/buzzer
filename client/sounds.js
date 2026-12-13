// Buzz sounds: short MP3 clips in client/sounds/, played on the host laptop only.
// The two "Buzzer" sounds are original (made by scripts/make-buzzers.mjs) and are in git.
// The meme clips are not (see client/sounds/SOURCES.md). A missing clip plays as a beep.
// Keep the order stable: saved games store each team's sound by its position.
// The server serves every file listed here and takes the sound count from this list.

export const SOUNDS = [
  { name: "Spiderman meme", file: "spiderman.mp3" },
  { name: "SpongeBob fail", file: "spongebob-fail.mp3" },
  { name: "Undertaker bell", file: "undertaker-bell.mp3" },
  { name: "Is ka karan", file: "iska-karan.mp3" },
  { name: "Hub intro", file: "hub-intro.mp3" },
  { name: "FAAAH", file: "faaah.mp3" },
  { name: "Anime wow", file: "anime-wow.mp3" },
  { name: "Among Us reveal", file: "among-us-reveal.mp3" },
  { name: "Anime ahh", file: "anime-ahh.mp3" },
  { name: "Romantic", file: "romantic.mp3" },
  { name: "Buzzer", file: "buzzer-classic.mp3" },
  { name: "Ding ding", file: "buzzer-ding.mp3" },
];

/** Longest a buzz plays, in seconds; longer clips fade out here. */
export const MAX_SECONDS = 3;
const FADE = 0.3;

export const soundUrl = (s) => "/client/sounds/" + s.file;

// Decoded clips, shared by every audio context (an AudioBuffer works in any of them).
const buffers = new Map();
function decode(i) {
  if (!buffers.has(i)) {
    const s = SOUNDS[i];
    const p = fetch(soundUrl(s))
      .then((r) => (r.ok ? r.arrayBuffer() : Promise.reject(new Error(r.status + " " + s.file))))
      .then((data) => new OfflineAudioContext(1, 1, 44100).decodeAudioData(data));
    p.catch(() => buffers.delete(i)); // let a later play retry
    buffers.set(i, p);
  }
  return buffers.get(i);
}

/**
 * Load every clip and return a volume factor for each, so they all play equally loud.
 * Loudness = the loudest 300 ms of the clip (within MAX_SECONDS), heard through a rough
 * "human ear" filter: we hear 1–5 kHz much more easily than bass or very high notes.
 */
export async function calibrate(target = 0.16) {
  return Promise.all(SOUNDS.map(async (_, i) => {
    try {
      const buf = await decode(i);
      const rate = 22050;
      const len = Math.min(buf.duration, MAX_SECONDS);
      const ctx = new OfflineAudioContext(1, Math.ceil(len * rate) + 1, rate);
      const src = ctx.createBufferSource();
      src.buffer = buf;
      const hp = ctx.createBiquadFilter();
      hp.type = "highpass"; hp.frequency.value = 400; hp.Q.value = 0.6;
      const lp = ctx.createBiquadFilter();
      lp.type = "lowpass"; lp.frequency.value = 7000; lp.Q.value = 0.6;
      src.connect(hp).connect(lp).connect(ctx.destination);
      src.start(0);
      const data = (await ctx.startRendering()).getChannelData(0);
      const win = Math.min(data.length, Math.round(rate * 0.3)), hop = Math.round(rate * 0.05);
      let loudest = 0;
      for (let k = 0; k + win <= data.length; k += hop) {
        let sum = 0;
        for (let j = k; j < k + win; j++) sum += data[j] * data[j];
        loudest = Math.max(loudest, Math.sqrt(sum / win));
      }
      return loudest > 0 ? Math.min(target / loudest, 6) : 1;
    } catch {
      return 1;
    }
  }));
}

const masters = new WeakMap();
/** Final stage: a limiter so boosted clips never distort. */
function master(ctx) {
  let m = masters.get(ctx);
  if (!m) {
    m = ctx.createDynamicsCompressor();
    m.threshold.value = -8; m.knee.value = 6; m.ratio.value = 12;
    m.attack.value = 0.003; m.release.value = 0.15;
    m.connect(ctx.destination);
    masters.set(ctx, m);
  }
  return m;
}

let current = null;
/** Play sound `i` at `volume` (the factor from calibrate()). Stops any sound still playing. */
export async function play(ctx, i, volume = 1) {
  const n = SOUNDS[i] ? i : 0;
  let buf;
  try { buf = await decode(n); } catch { buf = null; }
  stop(ctx);
  if (!buf) return beep(ctx, volume);
  const src = ctx.createBufferSource();
  src.buffer = buf;
  const g = ctx.createGain();
  const t0 = ctx.currentTime + 0.01;
  const len = Math.min(buf.duration, MAX_SECONDS);
  g.gain.setValueAtTime(volume, t0);
  if (buf.duration > MAX_SECONDS) {
    g.gain.setValueAtTime(volume, t0 + len - FADE);
    g.gain.linearRampToValueAtTime(0.0001, t0 + len);
  }
  src.connect(g).connect(master(ctx));
  src.start(t0);
  src.stop(t0 + len + 0.02);
  current = { src, g };
  src.onended = () => { g.disconnect(); if (current?.src === src) current = null; };
}

/** Stand-in for a clip that isn't on this laptop. */
function beep(ctx, volume) {
  const o = ctx.createOscillator(), g = ctx.createGain();
  const t = ctx.currentTime + 0.01;
  o.type = "square";
  o.frequency.value = 880;
  g.gain.setValueAtTime(0.0001, t);
  g.gain.linearRampToValueAtTime(0.12 * Math.min(volume, 1.5), t + 0.005);
  g.gain.exponentialRampToValueAtTime(0.0001, t + 0.3);
  o.connect(g).connect(master(ctx));
  o.start(t);
  o.stop(t + 0.32);
}

/** Quickly fade out whatever is playing. */
export function stop(ctx) {
  if (!current) return;
  const { src, g } = current;
  const t = ctx.currentTime;
  g.gain.cancelScheduledValues(t);
  g.gain.setValueAtTime(g.gain.value, t);
  g.gain.linearRampToValueAtTime(0.0001, t + 0.05);
  try { src.stop(t + 0.06); } catch { /* already stopped */ }
  current = null;
}
