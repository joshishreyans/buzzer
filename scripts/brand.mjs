// Single source of truth for the Buzzer logo: geometry + colours.
// The mark ("Pulse"): a red buzzer dot inside a ring of four ripple arcs. 64 × 64 grid.

export const COLORS = {
  ink: "#0B0B0C", // background
  red: "#FF3B30", // the buzzer dot
  paper: "#EDEDEF", // the letter stroke and pulse
};

const C = 32; // centre

/** Primitives, drawn in order. Angles in degrees, 0 = right, 90 = down (SVG coordinates). */
export const SHAPES = [
  // four ripple arcs, with gaps on the axes
  ...[0, 90, 180, 270].map((q) => ({ type: "arc", cx: C, cy: C, r: 20, a0: q + 17.5, a1: q + 72.5, width: 4, color: "paper" })),
  // the buzzer
  { type: "circle", cx: C, cy: C, r: 10, color: "red" },
];

export const TILE_RADIUS = 15;

const f = (n) => Math.round(n * 1000) / 1000;
const rad = (d) => (d * Math.PI) / 180;
const pt = (s, a) => [s.cx + s.r * Math.cos(rad(a)), s.cy + s.r * Math.sin(rad(a))];

function shapeSvg(s) {
  const fill = COLORS[s.color];
  const op = s.opacity != null && s.opacity < 1 ? ` stroke-opacity="${s.opacity}"` : "";
  if (s.type === "circle") return `<circle cx="${s.cx}" cy="${s.cy}" r="${s.r}" fill="${fill}"/>`;
  if (s.type === "half") return `<path d="M${s.cx} ${s.cy - s.r}A${s.r} ${s.r} 0 0 1 ${s.cx} ${s.cy + s.r}Z" fill="${fill}"/>`;
  if (s.type === "line") return `<path d="M${s.x1} ${s.y1}L${s.x2} ${s.y2}" stroke="${fill}" stroke-width="${s.width}" stroke-linecap="round"${op}/>`;
  const [x0, y0] = pt(s, s.a0), [x1, y1] = pt(s, s.a1);
  const large = s.a1 - s.a0 > 180 ? 1 : 0;
  return `<path d="M${f(x0)} ${f(y0)}A${s.r} ${s.r} 0 ${large} 1 ${f(x1)} ${f(y1)}" fill="none" stroke="${fill}" stroke-width="${s.width}" stroke-linecap="round"${op}/>`;
}

/** SVG for the mark. `tile` adds the dark rounded-square background used for app icons. */
export function markSvg({ tile = false, size } = {}) {
  const sz = size ? ` width="${size}" height="${size}"` : "";
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"${sz}>` +
    (tile ? `<rect width="64" height="64" rx="${TILE_RADIUS}" fill="${COLORS.ink}"/>` : "") +
    SHAPES.map(shapeSvg).join("") + `</svg>`;
}

const hex = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));

function hit(s, x, y) {
  if (s.type === "circle") return Math.hypot(x - s.cx, y - s.cy) <= s.r;
  if (s.type === "half") return x >= s.cx && Math.hypot(x - s.cx, y - s.cy) <= s.r;
  const h = s.width / 2;
  if (s.type === "line") {
    const dx = s.x2 - s.x1, dy = s.y2 - s.y1;
    const t = Math.max(0, Math.min(1, ((x - s.x1) * dx + (y - s.y1) * dy) / (dx * dx + dy * dy)));
    return Math.hypot(x - (s.x1 + t * dx), y - (s.y1 + t * dy)) <= h;
  }
  let a = (Math.atan2(y - s.cy, x - s.cx) * 180) / Math.PI;
  while (a < s.a0) a += 360;
  if (a >= s.a0 && a <= s.a1 && Math.abs(Math.hypot(x - s.cx, y - s.cy) - s.r) <= h) return true;
  return [s.a0, s.a1].some((e) => { const [ex, ey] = pt(s, e); return Math.hypot(x - ex, y - ey) <= h; });
}

/** Colour of one point of the icon for the rasteriser: [r, g, b, a] (0–255) or null. */
export function sample(x, y, { tile = true } = {}) {
  let out = null;
  if (tile) {
    const r = TILE_RADIUS;
    const qx = Math.max(r - x, 0, x - (64 - r)), qy = Math.max(r - y, 0, y - (64 - r));
    if (qx * qx + qy * qy <= r * r) out = [...hex(COLORS.ink), 255];
  }
  for (const s of SHAPES) {
    if (!hit(s, x, y)) continue;
    const c = hex(COLORS[s.color]), o = s.opacity ?? 1;
    const b = out ?? [0, 0, 0, 0];
    out = b[3]
      ? [c[0] * o + b[0] * (1 - o), c[1] * o + b[1] * (1 - o), c[2] * o + b[2] * (1 - o), 255]
      : [...c, 255 * o];
  }
  return out;
}
