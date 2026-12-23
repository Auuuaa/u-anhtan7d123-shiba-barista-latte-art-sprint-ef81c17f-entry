// Shiba Barista — a Shiba Inu barista pours a rosetta latte art in a warm cafe.
// Pure Node stdlib: own SDF rasterizer + own PNG encoder (node:zlib).
// Deterministic: same bytes every run. Writes entry.png (1024x1024).
import { deflateSync } from "node:zlib";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const W = 1024;
const H = 1024;
const buf = new Uint8ClampedArray(W * H * 4);

type Col = [number, number, number, number];
const C = (hex: string, a = 255): Col => [
  parseInt(hex.slice(1, 3), 16),
  parseInt(hex.slice(3, 5), 16),
  parseInt(hex.slice(5, 7), 16),
  a,
];

function blend(x: number, y: number, col: Col, cov: number): void {
  if (x < 0 || y < 0 || x >= W || y >= H) return;
  const a = (col[3] / 255) * cov;
  if (a <= 0) return;
  const i = (y * W + x) * 4;
  buf[i] = col[0] * a + buf[i] * (1 - a);
  buf[i + 1] = col[1] * a + buf[i + 1] * (1 - a);
  buf[i + 2] = col[2] * a + buf[i + 2] * (1 - a);
  buf[i + 3] = 255;
}

// Fill any shape described by a signed distance function (negative = inside).
function shape(
  x0: number, y0: number, x1: number, y1: number,
  sdf: (x: number, y: number) => number, col: Col,
): void {
  const ix0 = Math.max(0, Math.floor(x0)), iy0 = Math.max(0, Math.floor(y0));
  const ix1 = Math.min(W - 1, Math.ceil(x1)), iy1 = Math.min(H - 1, Math.ceil(y1));
  for (let y = iy0; y <= iy1; y++) {
    for (let x = ix0; x <= ix1; x++) {
      const d = sdf(x + 0.5, y + 0.5);
      const cov = Math.min(1, Math.max(0, 0.5 - d));
      if (cov > 0) blend(x, y, col, cov);
    }
  }
}

const circle = (cx: number, cy: number, r: number, col: Col) =>
  shape(cx - r - 1, cy - r - 1, cx + r + 1, cy + r + 1,
    (x, y) => Math.hypot(x - cx, y - cy) - r, col);

function ellipse(cx: number, cy: number, rx: number, ry: number, col: Col, rot = 0): void {
  const R = Math.max(rx, ry) + 1;
  const cos = Math.cos(rot), sin = Math.sin(rot);
  shape(cx - R, cy - R, cx + R, cy + R, (x, y) => {
    const dx = x - cx, dy = y - cy;
    const u = (dx * cos + dy * sin) / rx;
    const v = (-dx * sin + dy * cos) / ry;
    return (Math.hypot(u, v) - 1) * Math.min(rx, ry);
  }, col);
}

function rrect(x: number, y: number, w: number, h: number, r: number, col: Col): void {
  const cx = x + w / 2, cy = y + h / 2, hx = w / 2 - r, hy = h / 2 - r;
  shape(x - 1, y - 1, x + w + 1, y + h + 1, (px, py) => {
    const qx = Math.abs(px - cx) - hx, qy = Math.abs(py - cy) - hy;
    return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
  }, col);
}

const rect = (x: number, y: number, w: number, h: number, col: Col) =>
  rrect(x, y, w, h, 0.01, col);

function segDist(px: number, py: number, x1: number, y1: number, x2: number, y2: number): number {
  const dx = x2 - x1, dy = y2 - y1;
  const t = Math.min(1, Math.max(0, ((px - x1) * dx + (py - y1) * dy) / (dx * dx + dy * dy || 1)));
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

const capsule = (x1: number, y1: number, x2: number, y2: number, w: number, col: Col) =>
  shape(Math.min(x1, x2) - w, Math.min(y1, y2) - w, Math.max(x1, x2) + w, Math.max(y1, y2) + w,
    (x, y) => segDist(x, y, x1, y1, x2, y2) - w / 2, col);

type Pt = [number, number];
function poly(pts: Pt[], col: Col): void {
  let x0 = 1e9, y0 = 1e9, x1 = -1e9, y1 = -1e9;
  for (const [x, y] of pts) { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); }
  shape(x0 - 1, y0 - 1, x1 + 1, y1 + 1, (x, y) => {
    let inside = false, d = 1e9;
    for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
      const [xi, yi] = pts[i], [xj, yj] = pts[j];
      if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
      d = Math.min(d, segDist(x, y, xi, yi, xj, yj));
    }
    return inside ? -d : d;
  }, col);
}

// Arc ring between angles a0..a1 (radians, canvas convention).
function arc(cx: number, cy: number, r: number, w: number, a0: number, a1: number, col: Col): void {
  shape(cx - r - w, cy - r - w, cx + r + w, cy + r + w, (x, y) => {
    let ang = Math.atan2(y - cy, x - cx);
    while (ang < a0) ang += Math.PI * 2;
    if (ang > a1) {
      const d0 = Math.hypot(x - (cx + r * Math.cos(a0)), y - (cy + r * Math.sin(a0)));
      const d1 = Math.hypot(x - (cx + r * Math.cos(a1)), y - (cy + r * Math.sin(a1)));
      return Math.min(d0, d1) - w / 2;
    }
    return Math.abs(Math.hypot(x - cx, y - cy) - r) - w / 2;
  }, col);
}

function glow(cx: number, cy: number, r: number, col: Col, maxA: number): void {
  shape(cx - r, cy - r, cx + r, cy + r, (x, y) => {
    const t = Math.hypot(x - cx, y - cy) / r;
    return t >= 1 ? 1 : -0.5 + (1 - t) * 0; // coverage handled below via alpha trick
  }, [col[0], col[1], col[2], 0]);
  // radial falloff painted directly
  const ix0 = Math.max(0, Math.floor(cx - r)), iy0 = Math.max(0, Math.floor(cy - r));
  const ix1 = Math.min(W - 1, Math.ceil(cx + r)), iy1 = Math.min(H - 1, Math.ceil(cy + r));
  for (let y = iy0; y <= iy1; y++) for (let x = ix0; x <= ix1; x++) {
    const t = Math.hypot(x + 0.5 - cx, y + 0.5 - cy) / r;
    if (t < 1) blend(x, y, col, maxA * (1 - t) * (1 - t));
  }
}

// Heart centered at (cx,cy), half-width s, vertical squash sq.
function heart(cx: number, cy: number, s: number, sq: number, col: Col): void {
  ellipse(cx - s * 0.52, cy - s * 0.28 * sq, s * 0.55, s * 0.55 * sq, col);
  ellipse(cx + s * 0.52, cy - s * 0.28 * sq, s * 0.55, s * 0.55 * sq, col);
  poly([
    [cx - s * 1.02, cy - s * 0.18 * sq],
    [cx + s * 1.02, cy - s * 0.18 * sq],
    [cx, cy + s * 1.05 * sq],
  ], col);
}

// ---------- palette ----------
const INK = C("#4a2c17");        // warm dark brown outline
const WALL_T = C("#f6dfba"), WALL_B = C("#e9bd8d");
const WOOD = C("#8a5a33"), WOOD_D = C("#6e4525"), WOOD_L = C("#a9743f");
const FUR = C("#df8438"), FUR_D = C("#c96f2a"), CREAM = C("#fff2dd");
const PINK = C("#f2a49b"), NOSE = C("#3a2417");
const APRON = C("#2e6f6a"), APRON_D = C("#245a56"), SCARF = C("#c8452c");
const STEEL = C("#c9d2d8"), STEEL_D = C("#93a3ad"), STEEL_L = C("#eef3f6");
const COFFEE = C("#6b3a1e"), COFFEE_L = C("#8a5327"), MILK = C("#fff8ec");
const LAMP = C("#e2703a"), BULB = C("#ffd98a");

// ---------- background: warm cafe wall ----------
for (let y = 0; y < H; y++) {
  const t = y / H;
  const col: Col = [
    WALL_T[0] + (WALL_B[0] - WALL_T[0]) * t,
    WALL_T[1] + (WALL_B[1] - WALL_T[1]) * t,
    WALL_T[2] + (WALL_B[2] - WALL_T[2]) * t, 255,
  ];
  for (let x = 0; x < W; x++) blend(x, y, col, 1);
}
// wainscot band
rect(0, 640, W, 10, C("#d9a877", 160));

// window (left) with morning light
rrect(52, 96, 252, 356, 26, WOOD_D);
rrect(68, 112, 220, 324, 18, C("#cfe4e2"));
circle(140, 190, 40, C("#ffe9a8"));
ellipse(225, 175, 52, 20, C("#ffffff", 220));
ellipse(150, 300, 70, 22, C("#ffffff", 170));
ellipse(240, 360, 60, 18, C("#ffffff", 150));
rect(172, 112, 12, 324, WOOD_D);
rect(68, 264, 220, 12, WOOD_D);
// awning stripes over window
for (let i = 0; i < 6; i++) {
  const x = 44 + i * 46;
  poly([[x, 96], [x + 46, 96], [x + 38, 138], [x + 8, 138]],
    i % 2 ? CREAM : SCARF);
}
rrect(40, 88, 276, 16, 8, WOOD_D);

// menu board (right)
rrect(706, 84, 272, 238, 14, WOOD_D);
rrect(720, 98, 244, 210, 10, C("#31413a"));
for (let i = 0; i < 5; i++) {
  const y = 128 + i * 34;
  rrect(744, y, 118 - (i % 3) * 22, 11, 5, C("#f3e5c8", 235));
  rrect(896, y, 42, 11, 5, C("#e8b04b", 235));
  circle(730, y + 5, 5, C("#e8b04b"));
}
// tiny cup doodle on the board
rrect(826, 272, 40, 24, 6, C("#f3e5c8"));
arc(872, 284, 10, 6, -1.2, 1.2, C("#f3e5c8"));

// hanging lamps
for (const lx of [210, 512, 824]) {
  capsule(lx, 0, lx, 64, 6, INK);
  glow(lx, 118, 150, BULB, 0.35);
  poly([[lx - 52, 112], [lx + 52, 112], [lx + 24, 60], [lx - 24, 60]], LAMP);
  poly([[lx - 52, 112], [lx + 52, 112], [lx + 44, 122], [lx - 44, 122]], C("#c85a2c"));
  circle(lx, 122, 17, BULB);
}

// shelf with jars behind the barista (right of head, below menu)
rrect(664, 392, 300, 16, 6, WOOD);
for (const [jx, jc] of [[700, "#b5522f"], [762, "#2e6f6a"], [824, "#e8b04b"], [886, "#8a5a33"]] as const) {
  rrect(jx, 336, 44, 58, 8, C(jc));
  rrect(jx + 4, 326, 36, 14, 5, WOOD_D);
  ellipse(jx + 22, 366, 13, 10, C("#ffffff", 90));
}

// ---------- counter ----------
rect(0, 792, W, 232, WOOD);
rect(0, 792, W, 26, WOOD_L);
rect(0, 818, W, 8, WOOD_D);
for (let i = 0; i < 5; i++) rect(0, 872 + i * 34, W, 5, C("#5f3c1f", 140));
for (let i = 0; i < 6; i++) rect(90 + i * 170, 826, 6, 198, C("#5f3c1f", 110));

// ---------- Shiba barista ----------
// curled tail peeking on the left
arc(196, 660, 74, 52, Math.PI * 0.55, Math.PI * 1.95, INK);
arc(196, 660, 74, 40, Math.PI * 0.55, Math.PI * 1.95, FUR);
arc(196, 660, 74, 40, Math.PI * 1.55, Math.PI * 1.95, CREAM);

// body / shoulders
ellipse(428, 700, 218, 178, INK);
ellipse(428, 696, 208, 168, FUR);
// apron
poly([[330, 586], [526, 586], [566, 830], [290, 830]], INK);
poly([[338, 594], [518, 594], [556, 822], [300, 822]], APRON);
capsule(356, 596, 392, 540, 20, APRON_D);   // straps
capsule(500, 596, 464, 540, 20, APRON_D);
rrect(372, 716, 112, 76, 12, APRON_D);       // pocket
rrect(372, 716, 112, 18, 9, C("#1f4c49"));
circle(428, 660, 17, C("#e8b04b"));          // badge
heart(428, 660, 10, 1, C("#fff2dd"));
// neckerchief
poly([[368, 540], [488, 540], [428, 622]], INK);
poly([[376, 546], [480, 546], [428, 612]], SCARF);
circle(428, 556, 14, C("#a8361f"));

// ears
poly([[262, 332], [282, 138], [408, 252]], INK);
poly([[594, 332], [574, 138], [448, 252]], INK);
poly([[278, 318], [294, 164], [392, 254]], FUR);
poly([[578, 318], [562, 164], [464, 254]], FUR);
poly([[296, 296], [306, 196], [366, 256]], PINK);
poly([[560, 296], [550, 196], [490, 256]], PINK);

// head
ellipse(428, 402, 206, 184, INK);
ellipse(428, 398, 196, 174, FUR);
// cream cheeks + muzzle (classic shiba urajiro)
ellipse(428, 486, 152, 104, CREAM);
ellipse(300, 440, 62, 76, CREAM);
ellipse(556, 440, 62, 76, CREAM);
ellipse(428, 258, 52, 24, C("#eda85c", 150)); // forehead sheen
// brow dots (shiba maro-mayu)
ellipse(344, 344, 24, 13, CREAM);
ellipse(512, 344, 24, 13, CREAM);
// eyes — happy, focused on the pour (looking down-right)
ellipse(348, 396, 17, 21, NOSE);
ellipse(508, 396, 17, 21, NOSE);
circle(354, 404, 6, C("#ffffff"));
circle(514, 404, 6, C("#ffffff"));
arc(348, 382, 26, 8, Math.PI * 1.08, Math.PI * 1.72, FUR_D);
arc(508, 382, 26, 8, Math.PI * 1.28, Math.PI * 1.92, FUR_D);
// blush
ellipse(292, 462, 30, 17, C("#f2a49b", 170));
ellipse(564, 462, 30, 17, C("#f2a49b", 170));
// nose + mouth
ellipse(428, 466, 30, 21, NOSE);
ellipse(418, 458, 10, 6, C("#7a5a44"));
arc(410, 492, 20, 7, Math.PI * 0.15, Math.PI * 0.95, NOSE);
arc(446, 492, 20, 7, Math.PI * 0.05, Math.PI * 0.85, NOSE);
ellipse(428, 522, 20, 13, PINK); // tongue tip

// left arm resting toward the counter
capsule(300, 660, 238, 780, 74, INK);
capsule(300, 660, 238, 780, 60, FUR);
ellipse(232, 792, 44, 30, INK);
ellipse(232, 790, 38, 25, CREAM);
capsule(214, 782, 214, 798, 6, C("#d9c3a5"));
capsule(238, 780, 238, 800, 6, C("#d9c3a5"));

// right arm reaching out with the pitcher
capsule(548, 648, 694, 556, 78, INK);
capsule(548, 648, 694, 556, 64, FUR);
ellipse(620, 596, 52, 40, FUR_D);

// ---------- big cup in the foreground ----------
const cupX = 676, cupTop = 706;
// saucer
ellipse(cupX, 938, 268, 48, C("#000000", 60));
ellipse(cupX, 928, 262, 46, INK);
ellipse(cupX, 924, 254, 42, CREAM);
ellipse(cupX, 924, 180, 28, C("#e8d9bd"));
// handle (behind body edge)
arc(cupX + 238, 812, 72, 44, -Math.PI * 0.52, Math.PI * 0.52, INK);
arc(cupX + 238, 812, 72, 32, -Math.PI * 0.52, Math.PI * 0.52, CREAM);
// cup body: tapered with rounded bottom (sampled sides)
const cupPts: Pt[] = [];
for (let i = 0; i <= 10; i++) {
  const t = i / 10;
  cupPts.push([cupX - 222 + 52 * t * t, cupTop + 216 * t]);
}
for (let i = 1; i < 10; i++) {
  const a = Math.PI - (i / 10) * Math.PI;
  cupPts.push([cupX + 170 * Math.cos(a), cupTop + 216 + 26 * Math.sin(a) * 0 + 0]);
}
for (let i = 10; i >= 0; i--) {
  const t = i / 10;
  cupPts.push([cupX + 222 - 52 * t * t, cupTop + 216 * t]);
}
poly(cupPts.map(([x, y]) => [x + (x < cupX ? -7 : 7), y + 4] as Pt), INK);
poly(cupPts, CREAM);
// teal band + paw print on the cup
poly([[cupX - 196, 852], [cupX + 196, 852], [cupX + 182, 900], [cupX - 182, 900]], APRON);
ellipse(cupX, 886, 26, 15, CREAM);
for (const dx of [-36, -12, 12, 36]) ellipse(cupX + dx, 866, 9, 10, CREAM);
// rim + coffee surface
ellipse(cupX, cupTop, 228, 58, INK);
ellipse(cupX, cupTop, 220, 53, C("#e8d9bd"));
ellipse(cupX, cupTop, 204, 46, COFFEE);
ellipse(cupX, cupTop, 188, 40, COFFEE_L);

// latte art: wide rosetta leaves + heart tip, squashed by perspective
capsule(cupX, cupTop - 36, cupX, cupTop + 34, 8, MILK);
for (let i = 0; i < 4; i++) {
  const y = cupTop - 28 + i * 14;
  const s = 78 - i * 13;
  ellipse(cupX - s * 0.58, y, s * 0.6, 9.5, MILK, -0.3);
  ellipse(cupX + s * 0.58, y, s * 0.6, 9.5, MILK, 0.3);
  // coffee-coloured gaps between leaves keep the fern readable
  ellipse(cupX - s * 0.58, y + 8, s * 0.52, 4, COFFEE_L, -0.3);
  ellipse(cupX + s * 0.58, y + 8, s * 0.52, 4, COFFEE_L, 0.3);
}
heart(cupX, cupTop + 26, 40, 0.5, MILK);
ellipse(cupX - 120, cupTop - 8, 26, 7, C("#a9743f", 160));
ellipse(cupX + 126, cupTop + 10, 22, 6, C("#a9743f", 140));

// steam curls rising from the left rim of the cup
for (const [sx, ph] of [[508, 0], [566, 1.6]] as const) {
  for (let i = 0; i < 30; i++) {
    const t = i / 30;
    const x = sx + Math.sin(ph + t * 5.2) * 15;
    const y = 652 - t * 118;
    circle(x, y, 11 - t * 4, C("#ffffff", 62));
  }
}

// ---------- milk pitcher, tilted, pouring ----------
// stream first (behind pitcher lip, above coffee)
poly([[700, 612], [716, 618], [690, 700], [676, 700]], MILK);
capsule(708, 614, 684, 698, 9, MILK);
ellipse(cupX + 6, cupTop - 6, 20, 6, MILK);

// pitcher body (tilted jug): spout at lower-left, handle upper-right
poly([[712, 596], [756, 486], [842, 512], [822, 636], [748, 652]], INK);
poly([[720, 590], [760, 498], [832, 522], [814, 626], [750, 640]], STEEL);
poly([[720, 590], [760, 498], [786, 506], [758, 634], [750, 640]], STEEL_L);
poly([[796, 514], [832, 522], [814, 626], [786, 632]], STEEL_D);
// spout lip
poly([[712, 596], [692, 618], [724, 622]], STEEL_D);
// handle + paw gripping it
arc(856, 566, 44, 30, -Math.PI * 0.55, Math.PI * 0.6, INK);
arc(856, 566, 44, 19, -Math.PI * 0.55, Math.PI * 0.6, STEEL_D);
ellipse(722, 556, 46, 38, INK);
ellipse(722, 554, 40, 32, CREAM);
capsule(704, 540, 708, 564, 6, C("#d9c3a5"));
capsule(728, 536, 732, 562, 6, C("#d9c3a5"));

// coffee beans scattered on the counter
for (const [bx, by, r] of [[120, 952, 0.5], [176, 976, -0.4], [928, 966, 0.9], [968, 930, -0.7], [398, 972, 0.2]] as const) {
  ellipse(bx, by, 21, 14, C("#5a3418"), r);
  capsule(bx - 14 * Math.cos(r), by - 14 * Math.sin(r), bx + 14 * Math.cos(r), by + 14 * Math.sin(r), 5, C("#3c2210"));
}
// small croissant on a plate, left foreground
ellipse(150, 884, 104, 24, INK);
ellipse(150, 880, 98, 21, CREAM);
arc(150, 866, 58, 40, Math.PI * 1.02, Math.PI * 1.98, C("#c97e35"));
arc(150, 866, 58, 26, Math.PI * 1.1, Math.PI * 1.9, C("#e0a052"));
capsule(112, 838, 124, 872, 7, C("#b06a28"));
capsule(150, 830, 150, 866, 7, C("#b06a28"));
capsule(188, 838, 176, 872, 7, C("#b06a28"));

// warm vignette
glow(512, 470, 760, C("#7a4a1e"), 0.0); // no-op keep structure simple
for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
  const d = Math.hypot(x - 512, y - 470) / 780;
  if (d > 0.72) blend(x, y, C("#5a3418"), Math.min(0.22, (d - 0.72) * 0.55));
}

// ---------- PNG encoder ----------
const crcTable = new Int32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  crcTable[n] = c;
}
function crc32(data: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < data.length; i++) c = crcTable[(c ^ data[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  dv.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}
function encodePng(): Uint8Array {
  const raw = new Uint8Array(H * (1 + W * 4));
  for (let y = 0; y < H; y++) {
    const ro = y * (1 + W * 4);
    raw[ro] = 1; // Sub filter
    for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 4, o = ro + 1 + x * 4;
      for (let k = 0; k < 4; k++) {
        const left = x > 0 ? buf[i - 4 + k] : 0;
        raw[o + k] = (buf[i + k] - left) & 0xff;
      }
    }
  }
  const ihdr = new Uint8Array(13);
  const dv = new DataView(ihdr.buffer);
  dv.setUint32(0, W); dv.setUint32(4, H);
  ihdr[8] = 8; ihdr[9] = 6; // 8-bit RGBA
  const parts = [
    new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw, { level: 9 })),
    chunk("IEND", new Uint8Array(0)),
  ];
  const total = parts.reduce((s, p) => s + p.length, 0);
  const png = new Uint8Array(total);
  let off = 0;
  for (const p of parts) { png.set(p, off); off += p.length; }
  return png;
}

const png = encodePng();
const scriptDir = dirname(fileURLToPath(import.meta.url));
const candidates = [process.env.MAKEFUN_OUTPUT_DIR, scriptDir].filter(
  (d): d is string => typeof d === "string" && d.length > 0,
);
let written = false;
let lastErr: unknown = null;
for (const dir of candidates) {
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "entry.png"), png);
    written = true;
    break;
  } catch (err) {
    lastErr = err;
  }
}
if (!written) throw lastErr instanceof Error ? lastErr : new Error("could not write entry.png");
