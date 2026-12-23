// Shiba Barista — deterministic procedural illustration, 1024x1024 PNG.
// Pure Node stdlib. Every pixel is painted from signed-distance shapes
// (ellipses, capsules, polygons) with 1px analytic anti-aliasing, then
// encoded with a hand-rolled PNG writer. No randomness, no clock, no
// assets: two runs always produce byte-identical entry.png.
import zlib from "node:zlib";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const W = 1024;
const H = 1024;
const px = new Uint8Array(W * H * 3);

const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
const lerp = (a, b, t) => a + (b - a) * t;
// colours are [r,g,b] or [r,g,b,alpha]
const mix = (c1, c2, t) => [
  lerp(c1[0], c2[0], t),
  lerp(c1[1], c2[1], t),
  lerp(c1[2], c2[2], t),
  c1.length > 3 || c2.length > 3 ? lerp(c1[3] ?? 1, c2[3] ?? 1, t) : 1,
];
const withA = (c, a) => [c[0], c[1], c[2], a];
// deterministic per-pixel grain in [-1,1]
function grain(x, y) {
  let n = (x * 374761393 + y * 668265263) | 0;
  n = Math.imul(n ^ (n >>> 13), 1274126177);
  return (((n ^ (n >>> 16)) >>> 0) / 4294967295) * 2 - 1;
}

// ---- palette ------------------------------------------------------------
const INK = [74, 44, 30]; // warm brown outline
const WALL_TOP = [250, 231, 199];
const WALL_LOW = [243, 205, 158];
const SKY_TOP = [168, 216, 208];
const SKY_LOW = [253, 231, 178];
const WOOD = [146, 92, 55];
const WOOD_DARK = [110, 66, 38];
const WOOD_LIGHT = [184, 126, 76];
const FUR = [224, 138, 62];
const FUR_LIGHT = [244, 172, 96];
const FUR_DARK = [196, 108, 44];
const CREAM = [255, 243, 221];
const CREAM_SHADE = [246, 222, 188];
const APRON = [23, 126, 122];
const APRON_DARK = [15, 92, 90];
const APRON_LIGHT = [45, 158, 150];
const RED = [200, 67, 60];
const RED_DARK = [164, 48, 44];
const STEEL = [196, 205, 212];
const STEEL_DARK = [128, 142, 152];
const STEEL_LIGHT = [238, 244, 247];
const COFFEE = [107, 58, 34];
const COFFEE_DARK = [78, 40, 24];
const CREMA = [196, 132, 78];
const MILK = [255, 252, 244];
const PINK = [244, 164, 150];
const LEAF = [74, 140, 84];
const LEAF_DARK = [52, 110, 64];

// ---- SDF primitives (negative = inside) ---------------------------------
const ell = (cx, cy, rx, ry, rot = 0) => {
  const cs = Math.cos(rot);
  const sn = Math.sin(rot);
  const m = Math.min(rx, ry);
  return (x, y) => {
    const dx = x - cx;
    const dy = y - cy;
    const u = (dx * cs + dy * sn) / rx;
    const v = (-dx * sn + dy * cs) / ry;
    return (Math.sqrt(u * u + v * v) - 1) * m;
  };
};
const cap = (x1, y1, x2, y2, r) => (x, y) => {
  const vx = x2 - x1;
  const vy = y2 - y1;
  const t = clamp01(((x - x1) * vx + (y - y1) * vy) / (vx * vx + vy * vy));
  const dx = x - (x1 + vx * t);
  const dy = y - (y1 + vy * t);
  return Math.sqrt(dx * dx + dy * dy) - r;
};
function segDist(x, y, x1, y1, x2, y2) {
  const vx = x2 - x1;
  const vy = y2 - y1;
  const t = clamp01(((x - x1) * vx + (y - y1) * vy) / (vx * vx + vy * vy || 1));
  const dx = x - (x1 + vx * t);
  const dy = y - (y1 + vy * t);
  return Math.sqrt(dx * dx + dy * dy);
}
const poly = (pts) => (x, y) => {
  let d = Infinity;
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const [xi, yi] = pts[i];
    const [xj, yj] = pts[j];
    d = Math.min(d, segDist(x, y, xj, yj, xi, yi));
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) {
      inside = !inside;
    }
  }
  return inside ? -d : d;
};
const rrect = (cx, cy, hw, hh, r) => (x, y) => {
  const qx = Math.abs(x - cx) - (hw - r);
  const qy = Math.abs(y - cy) - (hh - r);
  const ax = Math.max(qx, 0);
  const ay = Math.max(qy, 0);
  return Math.sqrt(ax * ax + ay * ay) + Math.min(Math.max(qx, qy), 0) - r;
};
const ring = (cx, cy, rx, ry, w, rot = 0) => {
  const e = ell(cx, cy, rx, ry, rot);
  return (x, y) => Math.abs(e(x, y)) - w / 2;
};
const union = (...fs2) => (x, y) => Math.min(...fs2.map((f) => f(x, y)));
const inter = (...fs2) => (x, y) => Math.max(...fs2.map((f) => f(x, y)));
const grow = (f, by) => (x, y) => f(x, y) - by;

// ---- painter -------------------------------------------------------------
// fill: colour array, or (x,y) => colour array. feather: AA width in px.
function paint(sdf, box, fill, feather = 1) {
  const x0 = Math.max(0, Math.floor(box[0]));
  const y0 = Math.max(0, Math.floor(box[1]));
  const x1 = Math.min(W - 1, Math.ceil(box[2]));
  const y1 = Math.min(H - 1, Math.ceil(box[3]));
  const isFn = typeof fill === "function";
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const d = sdf(x + 0.5, y + 0.5);
      const cov = clamp01(0.5 - d / feather);
      if (cov <= 0) continue;
      const c = isFn ? fill(x, y) : fill;
      const a = cov * (c[3] ?? 1);
      if (a <= 0) continue;
      const i = (y * W + x) * 3;
      px[i] = px[i] * (1 - a) + c[0] * a;
      px[i + 1] = px[i + 1] * (1 - a) + c[1] * a;
      px[i + 2] = px[i + 2] * (1 - a) + c[2] * a;
    }
  }
}
const B = (cx, cy, rx, ry) => [cx - rx, cy - ry, cx + rx, cy + ry];
// shape with a warm ink outline drawn underneath
function outlined(sdf, box, fill, w = 5, ink = INK) {
  paint(grow(sdf, w), [box[0] - w - 2, box[1] - w - 2, box[2] + w + 2, box[3] + w + 2], ink);
  paint(sdf, box, fill);
}
// thick polyline through points; width may taper via widths array
function strokePath(pts, width, colour, feather = 1) {
  const segs = [];
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (let i = 0; i < pts.length - 1; i++) {
    const w0 = Array.isArray(width) ? width[i] : width;
    const w1 = Array.isArray(width) ? width[i + 1] : width;
    segs.push(cap(pts[i][0], pts[i][1], pts[i + 1][0], pts[i + 1][1], (w0 + w1) / 4));
    for (const p of [pts[i], pts[i + 1]]) {
      x0 = Math.min(x0, p[0]); y0 = Math.min(y0, p[1]);
      x1 = Math.max(x1, p[0]); y1 = Math.max(y1, p[1]);
    }
  }
  const m = (Array.isArray(width) ? Math.max(...width) : width) / 2 + feather + 2;
  paint(union(...segs), [x0 - m, y0 - m, x1 + m, y1 + m], colour, feather);
}
// 4-point sparkle star
function sparkle(cx, cy, r, colour) {
  const pts = [];
  for (let i = 0; i < 8; i++) {
    const ang = (i * Math.PI) / 4 - Math.PI / 2;
    const rad = i % 2 === 0 ? r : r * 0.28;
    pts.push([cx + Math.cos(ang) * rad, cy + Math.sin(ang) * rad]);
  }
  paint(poly(pts), B(cx, cy, r + 2, r + 2), colour);
}
// little paw print
function paw(cx, cy, s, colour, rot = 0) {
  const cs = Math.cos(rot);
  const sn = Math.sin(rot);
  const at = (dx, dy, rx, ry) =>
    paint(ell(cx + dx * cs - dy * sn, cy + dx * sn + dy * cs, rx, ry, rot),
      B(cx + dx, cy + dy, rx + ry, rx + ry), colour);
  at(0, s * 0.32, s * 0.52, s * 0.42);
  at(-s * 0.62, -s * 0.28, s * 0.2, s * 0.27);
  at(-s * 0.22, -s * 0.52, s * 0.21, s * 0.29);
  at(s * 0.22, -s * 0.52, s * 0.21, s * 0.29);
  at(s * 0.62, -s * 0.28, s * 0.2, s * 0.27);
}

// ============================ CAFE BACKDROP ===============================
// wall: warm vertical gradient + faint grain
paint(() => -1, [0, 0, W - 1, H - 1], (x, y) => {
  const c = mix(WALL_TOP, WALL_LOW, clamp01(y / 860));
  const g = grain(x, y) * 3.5;
  return [c[0] + g, c[1] + g, c[2] + g];
});
// wainscot band behind the counter
paint(rrect(512, 735, 512, 105, 4), [0, 628, W - 1, 842], (x, y) =>
  mix([122, 158, 146], [96, 134, 124], clamp01((y - 630) / 210)));
paint(cap(0, 632, W, 632, 5), [0, 622, W - 1, 642], WOOD_DARK);
for (let x = 64; x < W; x += 128) {
  paint(cap(x, 648, x, 828, 2.5), [x - 5, 643, x + 5, 833], withA([70, 104, 96], 0.55));
}

// arched window, centred behind the barista
const arch = union(ell(512, 318, 288, 228), rrect(512, 478, 288, 168, 12));
outlined(arch, B(512, 380, 292, 272), (x, y) =>
  mix(SKY_TOP, SKY_LOW, clamp01((y - 100) / 520)), 11, WOOD_DARK);
// morning sun + soft hills, clipped inside the arch
paint(inter(arch, ell(648, 238, 62, 62)), B(648, 238, 66, 66), withA([255, 214, 120], 0.9));
paint(inter(arch, ell(648, 238, 40, 40)), B(648, 238, 44, 44), [255, 226, 150]);
paint(inter(arch, ell(330, 668, 300, 130)), B(330, 668, 304, 134), withA([126, 176, 138], 0.85));
paint(inter(arch, ell(720, 690, 320, 140)), B(720, 690, 324, 144), withA([104, 158, 120], 0.85));
// window mullions
for (const mx of [368, 512, 656]) {
  paint(inter(arch, cap(mx, 96, mx, 646, 6)), [mx - 9, 92, mx + 9, 650], WOOD_DARK);
}
paint(inter(arch, cap(228, 392, 796, 392, 6)), [224, 383, 800, 401], WOOD_DARK);

// striped awning over the arch, scalloped hem
{
  const band = rrect(512, 138, 312, 42, 14);
  const scallops = [];
  for (let i = 0; i < 9; i++) scallops.push(ell(240 + i * 68, 178, 36, 24));
  const awning = union(band, ...scallops);
  outlined(awning, [196, 92, 828, 206], CREAM, 6, INK);
  for (let i = 0; i < 9; i += 2) {
    const stripe = rrect(240 + i * 68, 140, 34, 70, 6);
    paint(inter(awning, stripe), [200 + i * 68, 92, 278 + i * 68, 206], RED);
    paint(inter(awning, cap(206 + i * 68, 100, 206 + i * 68, 196, 3)),
      [200 + i * 68, 96, 212 + i * 68, 200], withA(RED_DARK, 0.6));
  }
}

// hanging oval sign with a paw, top centre
paint(cap(452, 0, 470, 34, 3), [446, 0, 476, 40], WOOD_DARK);
paint(cap(572, 0, 554, 34, 3), [548, 0, 578, 40], WOOD_DARK);
outlined(ell(512, 62, 96, 40), B(512, 62, 100, 44), WOOD, 6, WOOD_DARK);
paint(ell(512, 62, 82, 29), B(512, 62, 86, 33), [250, 236, 205]);
paw(512, 62, 26, RED);

// pendant lamps either side
for (const lx of [138, 886]) {
  paint(ell(lx, 196, 120, 110), B(lx, 196, 124, 114),
    (x, y) => withA([255, 214, 140], 0.16 * clamp01(1 - Math.hypot(x - lx, y - 196) / 118)), 60);
  paint(cap(lx, 0, lx, 118, 3.5), [lx - 6, 0, lx + 6, 124], INK);
  const shade = poly([[lx - 58, 178], [lx - 24, 116], [lx + 24, 116], [lx + 58, 178]]);
  outlined(shade, [lx - 62, 112, lx + 62, 182], (x) =>
    mix(APRON_LIGHT, APRON_DARK, clamp01((x - (lx - 58)) / 116)), 5);
  paint(ell(lx, 182, 30, 13), B(lx, 182, 34, 17), [255, 224, 150]);
  paint(ell(lx, 186, 13, 9), B(lx, 186, 17, 13), [255, 244, 200]);
}

// string lights sagging across the top corners
for (const [sx, ex] of [[-10, 330], [694, 1034]]) {
  const pts = [];
  for (let i = 0; i <= 24; i++) {
    const t = i / 24;
    pts.push([lerp(sx, ex, t), 26 + Math.sin(t * Math.PI) * 52]);
  }
  strokePath(pts, 3, withA(INK, 0.75));
  for (let i = 1; i < 8; i++) {
    const t = i / 8;
    const bx = lerp(sx, ex, t);
    const by = 26 + Math.sin(t * Math.PI) * 52;
    paint(ell(bx, by + 13, 17, 17), B(bx, by + 13, 20, 20),
      (x, y) => withA([255, 205, 120], 0.35 * clamp01(1 - Math.hypot(x - bx, y - by - 13) / 18)), 14);
    paint(cap(bx, by, bx, by + 7, 2.5), [bx - 5, by - 3, bx + 5, by + 10], INK);
    outlined(ell(bx, by + 15, 7.5, 9.5), B(bx, by + 15, 11, 13), [255, 216, 140], 2.5);
  }
}

// chalk menu board, left wall
outlined(rrect(150, 372, 96, 138, 10), B(150, 372, 100, 142), WOOD, 6, WOOD_DARK);
paint(rrect(150, 372, 82, 124, 8), B(150, 372, 86, 128), [52, 74, 66]);
{
  const chalk = withA([240, 246, 238], 0.9);
  // little chalk cup doodle
  strokePath([[118, 292], [118, 322], [130, 334], [166, 334], [178, 322], [178, 292]], 4, chalk);
  strokePath([[178, 300], [196, 302], [196, 318], [180, 322]], 4, chalk);
  strokePath([[136, 278], [132, 264], [140, 252]], 3.5, chalk);
  strokePath([[158, 278], [154, 264], [162, 252]], 3.5, chalk);
  // menu lines with prices
  const rows = [[356, 92], [388, 70], [420, 98], [452, 62]];
  for (const [ry, len] of rows) {
    strokePath([[92, ry], [92 + len, ry]], 5, withA([240, 246, 238], 0.75));
    paint(ell(214, ry, 5, 5), B(214, ry, 8, 8), chalk);
  }
  paw(150, 486, 17, withA([255, 214, 140], 0.95));
}

// shelf with jars + plant, right wall
paint(rrect(884, 356, 104, 11, 5), B(884, 356, 108, 15), WOOD_DARK);
paint(rrect(884, 348, 104, 7, 4), B(884, 348, 108, 11), WOOD_LIGHT);
for (const [jx, jw, jh, fill] of [
  [816, 30, 74, [120, 76, 44]],
  [884, 34, 92, [96, 58, 34]],
  [950, 28, 66, [214, 178, 120]],
]) {
  outlined(rrect(jx, 344 - jh / 2, jw, jh / 2, 12), B(jx, 344 - jh / 2, jw + 4, jh / 2 + 4),
    (x, y) => mix(fill, [255, 240, 214], 0.18 * clamp01(1 - Math.abs(x - (jx - jw * 0.35)) / jw)), 4);
  paint(rrect(jx, 344 - jh - 6, jw * 0.72, 9, 4), B(jx, 344 - jh - 6, jw, 13), WOOD_DARK);
  for (let i = 0; i < 7; i++) {
    const bx = jx - jw * 0.55 + ((i * 37) % Math.max(8, jw)) * 1.05;
    const by = 332 - ((i * 53) % Math.max(10, jh - 22));
    paint(ell(bx, by, 7, 5, i * 0.7), B(bx, by, 10, 8), withA([60, 36, 22], 0.55));
  }
}
// trailing plant on the shelf end
outlined(poly([[764, 306], [806, 306], [798, 344], [772, 344]]), [760, 302, 810, 348], RED, 4);
for (const [lx2, ly2, lr, rot] of [
  [758, 282, 26, -0.7], [786, 262, 30, -0.15], [814, 284, 25, 0.65],
  [772, 292, 20, -1.1], [802, 294, 19, 1.05],
]) {
  outlined(ell(lx2, ly2, lr, lr * 0.45, rot), B(lx2, ly2, lr + 4, lr + 4), LEAF, 3.5, LEAF_DARK);
}

// ============================ SHIBA BARISTA ===============================
// torso: cream shirt under a teal apron (counter will hide the bottom)
const torso = ell(398, 742, 216, 238);
outlined(torso, B(398, 742, 220, 242), (x, y) =>
  mix(CREAM, CREAM_SHADE, clamp01((y - 540) / 420)), 6);
// shirt sleeves hinted at the shoulders
paint(inter(torso, ell(214, 668, 62, 96, 0.35)), B(214, 668, 100, 100), CREAM_SHADE);
paint(inter(torso, ell(586, 656, 58, 92, -0.4)), B(586, 656, 96, 96), CREAM_SHADE);

// apron bib + skirt, straps over the shoulders
const apronBody = poly([
  [300, 586], [498, 586], [548, 742], [566, 952], [232, 952], [252, 742],
]);
outlined(apronBody, [226, 580, 572, 958], (x, y) =>
  mix(APRON_LIGHT, APRON, clamp01((y - 586) / 330)), 6);
paint(inter(apronBody, ell(520, 800, 90, 230)), B(520, 800, 94, 234), withA(APRON_DARK, 0.45));
paint(inter(apronBody, ell(292, 730, 52, 190)), B(292, 730, 56, 194), withA([255, 255, 255], 0.13));
strokePath([[322, 588], [300, 516]], 30, APRON_DARK);
strokePath([[476, 588], [500, 516]], 30, APRON_DARK);
strokePath([[322, 588], [300, 516]], 20, APRON);
strokePath([[476, 588], [500, 516]], 20, APRON);
// waist tie + stitching
paint(inter(apronBody, rrect(399, 726, 180, 15, 7)), [220, 706, 578, 746], APRON_DARK);
for (let x = 268; x <= 532; x += 26) {
  strokePath([[x, 726], [x + 13, 726]], 3.5, withA(CREAM, 0.8));
}
// chest pocket with a paw emblem + a pencil peeking out
outlined(rrect(338, 668, 52, 42, 12), B(338, 668, 56, 46), APRON_DARK, 4, INK);
paint(rrect(338, 668, 44, 34, 10), B(338, 668, 48, 38), APRON);
paw(338, 672, 24, withA(CREAM, 0.95));
strokePath([[366, 648], [378, 614]], 10, [240, 180, 70]);
strokePath([[378, 614], [382, 602]], 6, INK);
// brass buttons where straps meet the bib
for (const bx of [322, 476]) {
  outlined(ell(bx, 596, 11, 11), B(bx, 596, 15, 15), [232, 184, 92], 3.5);
  paint(ell(bx - 3, 592, 3.5, 3.5), B(bx - 3, 592, 6, 6), [255, 236, 180]);
}

// ears (behind the head): tall triangles with cream inner ear
const earL = poly([[248, 332], [252, 238], [282, 128], [306, 112], [356, 196], [392, 272]]);
const earR = poly([[548, 332], [544, 238], [514, 128], [490, 112], [440, 196], [404, 272]]);
outlined(earL, [242, 106, 398, 338], (x, y) => mix(FUR_LIGHT, FUR, clamp01((y - 110) / 220)), 6);
outlined(earR, [398, 106, 554, 338], (x, y) => mix(FUR_LIGHT, FUR, clamp01((y - 110) / 220)), 6);
paint(poly([[282, 300], [292, 216], [306, 164], [338, 226], [356, 282]]),
  [276, 158, 362, 306], [250, 214, 188]);
paint(poly([[514, 300], [504, 216], [490, 164], [458, 226], [440, 282]]),
  [434, 158, 520, 306], [250, 214, 188]);
paint(poly([[296, 284], [304, 222], [312, 196], [332, 240], [342, 276]]),
  [290, 190, 348, 290], PINK);
paint(poly([[500, 284], [492, 222], [484, 196], [464, 240], [454, 276]]),
  [448, 190, 506, 290], PINK);

// head: big round orange face, lighter on top, shaded at the jaw
const head = ell(398, 372, 208, 192);
outlined(head, B(398, 372, 214, 198), (x, y) =>
  mix(FUR_LIGHT, FUR, clamp01((y - 190) / 330)), 6);
paint(inter(head, ell(398, 566, 220, 90)), B(398, 566, 224, 94), withA(FUR_DARK, 0.35));
paint(inter(head, ell(300, 268, 130, 84, -0.35)), B(300, 268, 150, 110),
  withA([255, 226, 178], 0.2), 22);
// cream cheeks / muzzle (urajiro), two lobes meeting under the nose
paint(ell(318, 452, 104, 88, 0.25), B(318, 452, 116, 100), CREAM);
paint(ell(478, 452, 104, 88, -0.25), B(478, 452, 116, 100), CREAM);
paint(ell(398, 486, 96, 66), B(398, 486, 100, 70), CREAM);
paint(inter(ell(398, 486, 96, 66), ell(398, 548, 110, 40)), B(398, 548, 114, 44),
  withA(CREAM_SHADE, 0.7));
// faint forehead blaze between the eyes
paint(poly([[390, 306], [406, 306], [402, 386], [394, 386]]), [384, 300, 412, 392],
  withA(CREAM, 0.16));
// cream eyebrow spots, classic shiba
paint(ell(312, 330, 30, 15, -0.18), B(312, 330, 36, 22), CREAM);
paint(ell(484, 330, 30, 15, 0.18), B(484, 330, 36, 22), CREAM);

// eyes glancing down-right toward the cup, happy and focused
for (const ex of [314, 482]) {
  paint(ell(ex, 382, 21, 27), B(ex, 382, 25, 31), [52, 32, 24]);
  paint(ell(ex + 7, 392, 12, 16), B(ex + 7, 392, 16, 20), [30, 18, 14]);
  paint(ell(ex + 11, 376, 6, 8), B(ex + 11, 376, 10, 12), [255, 255, 255]);
  paint(ell(ex - 4, 398, 3.5, 4.5), B(ex - 4, 398, 7, 8), withA([255, 255, 255], 0.85));
  // upper eyelid line
  strokePath([[ex - 24, 372], [ex - 8, 356], [ex + 14, 356], [ex + 25, 370]], 7, INK);
}
// blush
paint(ell(262, 452, 34, 19, -0.2), B(262, 452, 40, 26), withA(PINK, 0.75), 10);
paint(ell(534, 452, 34, 19, 0.2), B(534, 452, 40, 26), withA(PINK, 0.75), 10);

// nose + smiling mouth with a tiny tongue
outlined(ell(398, 448, 37, 27), B(398, 448, 42, 32), [58, 36, 28], 4);
paint(ell(384, 438, 13, 8, -0.4), B(384, 438, 17, 12), withA([255, 255, 255], 0.55));
strokePath([[398, 474], [398, 490]], 6, INK);
strokePath([[398, 490], [368, 508], [340, 498]], 7, INK);
strokePath([[398, 490], [428, 508], [456, 498]], 7, INK);
outlined(ell(416, 516, 17, 21, 0.15), B(416, 516, 22, 26), [240, 130, 138], 4);
strokePath([[416, 502], [417, 528]], 4, withA([196, 84, 96], 0.8));
// chin tuft
strokePath([[378, 548], [398, 566], [418, 548]], 6, withA(FUR_DARK, 0.7));

// red polka-dot neckerchief: a curved band hugging the chin, knot + tails
const scarfPts = [[306, 532], [356, 556], [408, 562], [458, 554], [494, 530]];
strokePath(scarfPts, 54, INK);
strokePath(scarfPts, 43, RED);
strokePath(scarfPts.map(([x, y]) => [x, y + 13]), 14, withA(RED_DARK, 0.55));
const scarfTail = poly([[446, 576], [492, 566], [486, 656], [464, 620], [444, 652]]);
outlined(scarfTail, [438, 560, 498, 662], RED, 5);
for (const [dx, dy] of [[332, 548], [384, 562], [430, 556], [466, 606], [458, 636]]) {
  paint(ell(dx, dy, 6.5, 6.5), B(dx, dy, 10, 10), withA(CREAM, 0.92));
}
outlined(ell(474, 566, 20, 18), B(474, 566, 25, 23), RED_DARK, 4.5);
paint(ell(467, 559, 7, 6), B(467, 559, 10, 9), withA([255, 255, 255], 0.4));

// ============================ COUNTER =====================================
const counter = poly([[0, 812], [W, 812], [W, H], [0, H]]);
paint(counter, [0, 806, W - 1, H - 1], (x, y) => {
  const c = mix(WOOD_LIGHT, WOOD_DARK, clamp01((y - 812) / 212));
  const g = grain(x >> 1, y) * 5 + Math.sin(x * 0.021 + Math.sin(y * 0.11) * 2.2) * 4;
  return [c[0] + g, c[1] + g * 0.8, c[2] + g * 0.6];
});
paint(cap(0, 812, W, 812, 6), [0, 802, W - 1, 822], [214, 158, 102]);
paint(cap(0, 824, W, 824, 3), [0, 818, W - 1, 830], withA(WOOD_DARK, 0.65));
for (const py of [884, 944, 996]) {
  paint(cap(0, py, W, py, 2.5), [0, py - 5, W - 1, py + 5], withA([70, 42, 24], 0.5));
}
for (let i = 0; i <= 6; i++) {
  const tx = i * 171;
  strokePath([[tx, 826], [tx + (tx - 512) * 0.16, 1024]], 3, withA([70, 42, 24], 0.35));
}
// soft contact shadow where the barista meets the counter
paint(ell(398, 838, 250, 34), B(398, 838, 254, 38), withA([60, 34, 18], 0.28), 26);

// coffee bag on the counter, far left
outlined(rrect(88, 758, 52, 72, 14), B(88, 758, 56, 76), (x, y) =>
  mix([168, 104, 62], [128, 74, 42], clamp01((y - 690) / 140)), 5);
paint(rrect(88, 700, 52, 16, 8), B(88, 700, 56, 20), WOOD_DARK);
outlined(rrect(88, 772, 34, 40, 8), B(88, 772, 38, 44), CREAM, 3.5);
paw(88, 766, 20, RED);
strokePath([[68, 800], [108, 800]], 4, withA(WOOD_DARK, 0.8));

// left arm resting on the counter, paw flat beside the croissant
strokePath([[268, 682], [262, 824]], 82, INK);
strokePath([[268, 682], [262, 824]], 70, CREAM);
strokePath([[264, 752], [262, 824]], 72, CREAM_SHADE);
outlined(ell(264, 846, 56, 34), B(264, 846, 61, 39), (x, y) =>
  mix(FUR_LIGHT, FUR, clamp01((y - 816) / 60)), 5);
paint(ell(264, 854, 38, 19), B(264, 854, 42, 23), CREAM);
for (const tx of [234, 264, 294]) {
  strokePath([[tx, 856], [tx, 872]], 5, withA(INK, 0.7));
}

// croissant on a plate, front left
paint(ell(142, 958, 118, 24), B(142, 958, 122, 28), withA([60, 34, 18], 0.3), 16);
outlined(ell(142, 942, 114, 30), B(142, 942, 119, 35), MILK, 5);
paint(ell(142, 938, 90, 21), B(142, 938, 94, 25), [238, 228, 210]);
for (const [cx2, cy2, rx2, ry2, rot] of [
  [76, 924, 36, 25, 0.55], [110, 908, 42, 32, 0.28], [148, 902, 46, 36, 0],
  [186, 908, 42, 32, -0.28], [216, 924, 36, 25, -0.55],
]) {
  outlined(ell(cx2, cy2, rx2, ry2, rot), B(cx2, cy2, rx2 + 8, ry2 + 8), (x, y) =>
    mix([238, 178, 96], [204, 128, 58], clamp01((y - 870) / 80)), 4);
}
for (const [ax, ay] of [[98, 904], [132, 892], [168, 892], [200, 906]]) {
  strokePath([[ax, ay], [ax + 4, ay + 24]], 5, withA([150, 88, 38], 0.75));
}
paint(ell(148, 888, 32, 11, -0.1), B(148, 888, 36, 15), withA([255, 226, 170], 0.8), 8);

// ============================ CUP + LATTE ART =============================
paint(ell(712, 946, 252, 34), B(712, 946, 256, 38), withA([60, 34, 18], 0.32), 20);
// handle first so the body overlaps its roots
paint(ring(916, 824, 50, 64, 42), B(916, 824, 76, 90), INK);
paint(ring(916, 824, 50, 64, 31), B(916, 824, 70, 84), MILK);
paint(ring(916, 824, 50, 64, 12), B(916, 824, 60, 74), withA(CREAM_SHADE, 0.8));
// saucer
outlined(ell(708, 910, 242, 47), B(708, 910, 248, 53), (x, y) =>
  mix(MILK, [232, 218, 196], clamp01((y - 866) / 92)), 5);
paint(ell(708, 904, 196, 34), B(708, 904, 200, 38), [240, 230, 212]);
// cup body
const cupBody = ell(708, 822, 204, 104);
outlined(cupBody, B(708, 822, 210, 110), (x, y) =>
  mix(MILK, [236, 222, 200], clamp01((y - 726) / 196)), 6);
paint(inter(cupBody, ell(884, 836, 92, 120)), B(884, 836, 96, 124), withA(CREAM_SHADE, 0.75));
paint(inter(cupBody, ell(566, 812, 46, 96, 0.18)), B(566, 812, 80, 110),
  withA([255, 255, 255], 0.85));
// teal band + paw emblem on the cup front
paint(inter(cupBody, rrect(708, 852, 212, 15, 6)), [492, 833, 924, 871], APRON);
paint(inter(cupBody, rrect(708, 852, 212, 4, 2)), [492, 844, 924, 860], APRON_LIGHT);
paw(708, 894, 21, APRON);
// coffee surface with crema edge
outlined(ell(708, 764, 204, 60), B(708, 764, 210, 66), MILK, 5);
paint(ell(708, 764, 190, 53), B(708, 764, 194, 57), (x, y) =>
  mix(CREMA, COFFEE, clamp01(Math.hypot((x - 708) / 190, (y - 764) / 53) * 1.15)));
paint(ell(708, 764, 172, 46), B(708, 764, 176, 50), (x, y) =>
  mix(COFFEE, COFFEE_DARK, clamp01((y - 722) / 84)));
paint(ring(708, 764, 181, 49, 5), B(708, 764, 188, 56), withA(CREMA, 0.85));
// tulip latte art: stacked milk hearts, each ringed with a thin coffee
// line so the layers stay distinct, over a short stem
const heartSdf = (cx, cy, w, h) => union(
  ell(cx - w * 0.24, cy - h * 0.22, w * 0.27, h * 0.34, -0.3),
  ell(cx + w * 0.24, cy - h * 0.22, w * 0.27, h * 0.34, 0.3),
  poly([[cx - w * 0.46, cy - h * 0.12], [cx + w * 0.46, cy - h * 0.12], [cx, cy + h * 0.58]]),
);
strokePath([[708, 814], [708, 798]], [8, 11], MILK);
for (const [hy, hw, hh] of [
  [796, 214, 46], [779, 178, 42], [764, 142, 38], [751, 108, 33], [740, 76, 28],
]) {
  const hs = heartSdf(708, hy, hw, hh);
  outlined(hs, B(708, hy, hw * 0.55 + 4, hh * 0.75 + 4), withA(MILK, 0.97), 2.5,
    withA(COFFEE_DARK, 0.65));
}
// two flat fern leaves flanking the base of the tulip
for (const side of [-1, 1]) {
  paint(ell(708 + side * 118, 792, 42, 11, side * -0.32),
    B(708 + side * 118, 792, 50, 26), withA(MILK, 0.9));
  paint(ell(708 + side * 104, 774, 32, 9, side * -0.42),
    B(708 + side * 104, 774, 40, 22), withA(MILK, 0.82));
}
// milk dots flanking the art
for (const [dx, dy, dr] of [[596, 756, 7], [820, 756, 7], [622, 786, 5], [794, 786, 5]]) {
  paint(ell(dx, dy, dr, dr * 0.62), B(dx, dy, dr + 3, dr + 3), withA(MILK, 0.9));
}
// rim light on the near edge of the cup
strokePath([[548, 796], [620, 820], [708, 828], [796, 820], [868, 796]], 5,
  withA([255, 255, 255], 0.75));

// curling steam, left and right of the pour
for (const [sx, phase] of [[556, 0], [856, 2.1]]) {
  const pts = [];
  for (let i = 0; i <= 20; i++) {
    const t = i / 20;
    pts.push([sx + Math.sin(t * 5.2 + phase) * 20 * t, lerp(724, 566, t)]);
  }
  strokePath(pts, 13, withA([255, 252, 246], 0.34), 9);
  strokePath(pts, 6, withA([255, 255, 255], 0.4), 6);
}

// ============================ PITCHER + POUR ==============================
// right arm reaching out, sleeve then fur forearm to the pitcher handle
strokePath([[552, 648], [636, 596]], 100, INK);
strokePath([[552, 648], [636, 596]], 88, CREAM);
strokePath([[596, 622], [636, 596]], 90, CREAM_SHADE);
strokePath([[624, 602], [612, 572]], 62, INK);
strokePath([[624, 602], [612, 572]], 52, FUR);
// pitcher handle (paw will grip over it)
paint(ring(608, 574, 36, 54, 26), B(608, 574, 54, 72), INK);
paint(ring(608, 574, 36, 54, 16), B(608, 574, 50, 68), STEEL_DARK);
// tilted steel pitcher, spout tipped toward the cup
const pitcher = poly([
  [634, 514], [720, 494], [752, 552], [746, 612], [716, 652], [648, 656], [616, 606], [618, 548],
]);
const spout = poly([[706, 498], [788, 546], [792, 556], [744, 584], [720, 540]]);
outlined(spout, [700, 492, 798, 590], (x, y) =>
  mix(STEEL_LIGHT, STEEL, clamp01((y - 498) / 86)), 5);
outlined(pitcher, [610, 488, 758, 662], (x, y) =>
  mix(STEEL_LIGHT, STEEL_DARK, clamp01((x - 616) / 140) * 0.75 + clamp01((y - 500) / 160) * 0.25), 6);
paint(inter(pitcher, poly([[640, 522], [668, 516], [660, 648], [638, 640]])),
  [632, 510, 674, 654], withA([255, 255, 255], 0.75));
paint(inter(pitcher, ell(726, 600, 40, 74)), B(726, 600, 44, 78), withA(STEEL_DARK, 0.5));
// milk surface visible in the tilted mouth
outlined(ell(678, 510, 50, 15, -0.16), B(678, 510, 58, 24), MILK, 4);
paint(ell(678, 510, 38, 10, -0.16), B(678, 510, 46, 18), [250, 240, 222]);
// paw gripping the handle, toe lines on top
outlined(ell(600, 568, 36, 44, 0.25), B(600, 568, 46, 54), (x, y) =>
  mix(FUR_LIGHT, FUR, clamp01((y - 528) / 80)), 5);
paint(ell(592, 586, 22, 26, 0.25), B(592, 586, 30, 34), CREAM);
for (const [tx, ty] of [[578, 540], [602, 534], [624, 542]]) {
  strokePath([[tx, ty], [tx + 2, ty + 18]], 5, withA(INK, 0.75));
}
// the milk stream: soft brown halo for definition, then bright milk
const streamPts = [[786, 554], [772, 616], [744, 682], [720, 724], [709, 740]];
strokePath(streamPts, [19, 16, 13, 10, 8], withA([90, 54, 32], 0.35), 4);
strokePath(streamPts, [13, 11, 8.5, 6.5, 5], MILK);
strokePath(streamPts.map(([x, y]) => [x - 2, y]), [5, 4, 3.5, 3, 2.5],
  withA([255, 255, 255], 0.95));
// splash ripples + droplets where the stream meets the heart
paint(ring(708, 742, 30, 9, 4), B(708, 742, 36, 15), withA(MILK, 0.85));
paint(ring(708, 744, 48, 13, 3.5), B(708, 744, 54, 19), withA(MILK, 0.55));
for (const [dx, dy, dr] of [[676, 726, 5], [742, 720, 4.5], [758, 744, 4], [662, 748, 4]]) {
  paint(ell(dx, dy, dr, dr), B(dx, dy, dr + 3, dr + 3), MILK);
}

// scattered coffee beans on the counter
for (const [bx, by, rot] of [
  [392, 928, 0.4], [438, 962, -0.7], [352, 972, 1.1], [492, 900, 0.2],
  [936, 962, 0.8], [884, 988, -0.4], [120, 990, 0.5], [300, 912, -1.0],
]) {
  outlined(ell(bx, by, 15, 10.5, rot), B(bx, by, 20, 16), [92, 56, 34], 3.5);
  const cs = Math.cos(rot);
  const sn = Math.sin(rot);
  strokePath([[bx - 11 * cs, by - 11 * sn], [bx, by + 2], [bx + 11 * cs, by + 11 * sn]],
    3.5, withA([52, 30, 18], 0.9));
}
// sparkles around the finished pour
sparkle(516, 668, 19, withA([255, 230, 170], 0.95));
sparkle(896, 640, 15, withA([255, 230, 170], 0.9));
sparkle(472, 250, 14, withA([255, 240, 205], 0.85));
sparkle(838, 452, 12, withA([255, 240, 205], 0.8));

// ============================ PNG ENCODER =================================
const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([len, body, crc]);
}
function encodePng() {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(W, 0);
  ihdr.writeUInt32BE(H, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // colour type: truecolour RGB
  const raw = Buffer.alloc(H * (1 + W * 3));
  for (let y = 0; y < H; y++) {
    raw[y * (1 + W * 3)] = 0; // filter: none
    Buffer.from(px.buffer, y * W * 3, W * 3).copy(raw, y * (1 + W * 3) + 1);
  }
  const idat = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", idat),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

// ============================ OUTPUT ======================================
// Write entry.png into MAKEFUN_OUTPUT_DIR when provided, else beside this
// script. Never write into process.cwd() (the grader runs from a
// read-only root). Every attempt is guarded so a bad path cannot crash
// the run before a fallback has had its chance.
const png = encodePng();
const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const candidates = [];
if (process.env.MAKEFUN_OUTPUT_DIR) candidates.push(process.env.MAKEFUN_OUTPUT_DIR);
candidates.push(scriptDir);
let written = null;
for (const dir of candidates) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    const target = path.join(dir, "entry.png");
    fs.writeFileSync(target, png);
    written = target;
    break;
  } catch {
    // try the next candidate
  }
}
if (!written) {
  try {
    fs.writeFileSync(path.join(scriptDir, "entry.png"), png);
    written = path.join(scriptDir, "entry.png");
  } catch {
    process.exitCode = 1;
  }
}
if (written) console.log(`entry.png written: ${written} (${png.length} bytes, ${W}x${H})`);
